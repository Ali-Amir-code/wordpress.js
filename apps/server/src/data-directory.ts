import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

export const INCOMPLETE_FILE = '.wordpressjs-incomplete';

export async function canonicalLocation(path: string) {
  const absolute = resolve(path);
  const result = resolve(await realpath(dirname(absolute)), basename(absolute));
  const info = await lstat(result).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (info?.isSymbolicLink()) throw new Error('Symbolic-link destinations are not supported.');
  return result;
}
export async function requireDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error('Use a real local directory, not a symbolic link.');
}
export async function requireAbsent(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(
    'The destination already exists. Choose a new directory; existing data is never overwritten.',
  );
}
export async function assertDataReady(directory: string) {
  for (const name of [INCOMPLETE_FILE, 'manifest.json']) {
    try {
      await lstat(resolve(directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    throw new Error(
      'This directory is an incomplete operation or a backup bundle. Restore into a fresh directory before starting the site.',
    );
  }
}

// Cooperating server/CLI processes on one host. Never guess that a lease is stale.
export async function acquireDataLease(path: string, purpose: 'server' | 'backup' | 'restore') {
  const directory = await canonicalLocation(path);
  const lockPath = directory + '.wordpressjs-lock';
  let file;
  try {
    file = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(
      `Data directory is in use or has a stale lease: ${lockPath}. Stop the service first. See docs/BACKUPS.md for crash recovery; leases are never removed automatically.`,
    );
  }
  const token = randomUUID();
  try {
    await file.writeFile(
      JSON.stringify({
        version: 1,
        token,
        pid: process.pid,
        host: hostname(),
        purpose,
        createdAt: new Date().toISOString(),
      }),
    );
    await file.sync();
  } catch (error) {
    await file.close();
    await unlink(lockPath);
    throw error;
  }
  const identity = await file.stat();
  await file.close();
  let released = false;
  return {
    directory,
    async release() {
      if (released) return;
      released = true;
      const current = await lstat(lockPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      // Never unlink a replacement lease if an operator removed ours while we were running.
      if (current && current.dev === identity.dev && current.ino === identity.ino)
        await unlink(lockPath);
    },
  };
}

export async function readBoundedFile(path: string, maxBytes: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > maxBytes)
      throw new Error('A backup file is not a regular standalone file or exceeds its byte limit.');
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('A backup file changed while being read.');
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}
export async function writeDurableFile(path: string, bytes: string | Buffer) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}
export async function syncDirectory(path: string) {
  const directory = await open(path, constants.O_RDONLY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
export async function createIncompleteDirectory(path: string, purpose: 'backup' | 'restore') {
  await mkdir(path, { mode: 0o700 });
  await writeDurableFile(resolve(path, INCOMPLETE_FILE), purpose + '\n');
  await syncDirectory(path);
  await syncDirectory(dirname(path));
}
export async function completeDirectory(path: string) {
  await syncDirectory(path);
  await unlink(resolve(path, INCOMPLETE_FILE));
  await syncDirectory(path);
  await syncDirectory(dirname(path));
}
