import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import sharp from 'sharp';
import { MEDIA_LIMITS } from '@wordpressjs/core';
import {
  BACKUP_LIMITS,
  backupManifestSchema,
  backupOriginSchema,
  validateBackupData,
  type BackupManifest,
  type BackupData,
} from '@wordpressjs/core/backup';
import {
  acquireDataLease,
  assertDataReady,
  canonicalLocation,
  completeDirectory,
  createIncompleteDirectory,
  INCOMPLETE_FILE,
  readBoundedFile,
  requireAbsent,
  requireDirectory,
  syncDirectory,
  writeDurableFile,
} from './data-directory';
import { readBackupSnapshot, restoreBackupDatabase } from './backup-repository';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
function separatePaths(a: string, b: string) {
  const within = (parent: string, child: string) => {
    const path = relative(parent, child);
    return !path || (path !== '..' && !path.startsWith('..' + sep) && !path.startsWith(sep));
  };
  if (within(a, b) || within(b, a))
    throw new Error(
      'Source and destination directories must be separate, with neither inside the other.',
    );
}
function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('A backup JSON file is invalid or is not UTF-8.');
  }
}
function matchBytes(bytes: Buffer, expected: { bytes: number; sha256: string }) {
  if (bytes.length !== expected.bytes || digest(bytes) !== expected.sha256)
    throw new Error(
      'Backup checksum or byte count does not match. The bundle is damaged or has changed.',
    );
}
async function checkImage(bytes: Buffer, image: BackupData['media'][number]) {
  const decoder = sharp(bytes, {
    limitInputPixels: MEDIA_LIMITS.outputDimension ** 2,
    failOn: 'warning',
    animated: false,
  }).timeout({ seconds: 5 });
  try {
    const metadata = await decoder.metadata();
    if (
      metadata.format !== 'webp' ||
      (metadata.pages || 1) !== 1 ||
      metadata.width !== image.width ||
      metadata.height !== image.height
    )
      throw new Error('Invalid image');
    // Force a complete bounded decode, not just a header check, without changing the stored bytes.
    await decoder.raw().toBuffer();
  } catch {
    throw new Error('A backup image is corrupt, animated or has different dimensions.');
  } finally {
    decoder.destroy();
  }
}
async function exactEntries(directory: string, names: string[]) {
  const actual = await readdir(directory);
  if (actual.length !== names.length || actual.some((name) => !names.includes(name)))
    throw new Error('Backup contains missing, unexpected or incomplete files.');
}
async function inspectBackup(path: string, allowIncomplete = false) {
  const directory = await canonicalLocation(path);
  await requireDirectory(directory);
  await exactEntries(directory, [
    'manifest.json',
    'site.json',
    'media',
    ...(allowIncomplete ? [INCOMPLETE_FILE] : []),
  ]);
  await requireDirectory(resolve(directory, 'media'));
  const manifestBytes = await readBoundedFile(
    resolve(directory, 'manifest.json'),
    BACKUP_LIMITS.manifestBytes,
  );
  const parsed = backupManifestSchema.safeParse(parseJson(manifestBytes));
  if (!parsed.success)
    throw new Error('Backup manifest has an unsupported version or invalid fields.');
  const manifest = parsed.data;
  const bytes = await readBoundedFile(resolve(directory, 'site.json'), BACKUP_LIMITS.dataBytes);
  matchBytes(bytes, manifest.data);
  const data = validateBackupData(parseJson(bytes), manifest.sourceSiteUrl);
  const entries = new Map(manifest.media.map((item) => [item.id, item]));
  if (entries.size !== manifest.media.length || entries.size !== data.media.length)
    throw new Error('Backup image inventory is inconsistent.');
  await exactEntries(
    resolve(directory, 'media'),
    data.media.map((item) => `${item.id}.webp`),
  );
  for (const item of data.media) {
    const expected = entries.get(item.id);
    if (!expected || expected.bytes !== item.bytes)
      throw new Error('Backup image inventory is inconsistent.');
    const bytes = await readBoundedFile(
      resolve(directory, 'media', `${item.id}.webp`),
      BACKUP_LIMITS.imageBytes,
    );
    matchBytes(bytes, expected);
    await checkImage(bytes, item);
  }
  return { directory, manifest, data, fingerprint: digest(manifestBytes) };
}
function report(backup: Awaited<ReturnType<typeof inspectBackup>>) {
  return {
    format: 'wordpressjs-backup',
    version: 1,
    fingerprint: backup.fingerprint,
    createdAt: backup.manifest.createdAt,
    sourceSiteUrl: backup.manifest.sourceSiteUrl,
    content: backup.data.content.length,
    published: backup.data.content.filter((item) => item.published).length,
    versions: backup.data.revisions.length,
    images: backup.data.media.length,
    imageBytes: backup.data.media.reduce((sum, item) => sum + item.bytes, 0),
    restoredSessions: 0,
  };
}
export async function verifyBackup(path: string) {
  return report(await inspectBackup(path));
}

export async function createBackup(options: {
  dataDirectory: string;
  destination: string;
  siteUrl: string;
}) {
  const source = await canonicalLocation(options.dataDirectory),
    destination = await canonicalLocation(options.destination);
  separatePaths(source, destination);
  backupOriginSchema.parse(options.siteUrl);
  await requireDirectory(source);
  await requireAbsent(destination);
  const sourceLease = await acquireDataLease(source, 'backup');
  let destinationLease: Awaited<ReturnType<typeof acquireDataLease>> | undefined;
  let db: DatabaseSync | undefined;
  try {
    await assertDataReady(source);
    destinationLease = await acquireDataLease(destination, 'backup');
    // Reject linked databases too; backups never follow files outside the selected data directory.
    const databasePath = resolve(source, 'wordpressjs.sqlite');
    const info = await lstat(databasePath);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
      throw new Error('Source database must be a regular standalone file.');
    db = new DatabaseSync(databasePath, { readOnly: true });
    db.exec('BEGIN');
    const data = readBackupSnapshot(db, options.siteUrl);
    const bytes = jsonBytes(data);
    if (bytes.length > BACKUP_LIMITS.dataBytes)
      throw new Error('Site data exceeds the backup byte limit.');
    await createIncompleteDirectory(destination, 'backup');
    await mkdir(resolve(destination, 'media'), { mode: 0o700 });
    await writeDurableFile(resolve(destination, 'site.json'), bytes);
    const media: BackupManifest['media'] = [];
    if (data.media.length) await requireDirectory(resolve(source, 'media'));
    for (const item of data.media) {
      const bytes = await readBoundedFile(
        resolve(source, 'media', `${item.id}.webp`),
        BACKUP_LIMITS.imageBytes,
      );
      if (bytes.length !== item.bytes)
        throw new Error('Source image byte count differs from its catalog.');
      await checkImage(bytes, item);
      await writeDurableFile(resolve(destination, 'media', `${item.id}.webp`), bytes);
      media.push({ id: item.id, bytes: bytes.length, sha256: digest(bytes) });
    }
    await syncDirectory(resolve(destination, 'media'));
    const manifest: BackupManifest = {
      format: 'wordpressjs-backup',
      version: 1,
      databaseVersion: 5,
      createdAt: new Date().toISOString(),
      sourceSiteUrl: options.siteUrl,
      data: { bytes: bytes.length, sha256: digest(bytes) },
      media,
    };
    await writeDurableFile(resolve(destination, 'manifest.json'), jsonBytes(manifest));
    const checked = await inspectBackup(destination, true);
    db.exec('COMMIT');
    await completeDirectory(destination);
    return { ...report(checked), destination };
  } finally {
    try {
      db?.close();
    } finally {
      try {
        await destinationLease?.release();
      } finally {
        await sourceLease.release();
      }
    }
  }
}

export async function restoreBackup(options: {
  source: string;
  destination: string;
  apply?: boolean;
  expect?: string;
  siteUrl?: string;
}) {
  const backup = await inspectBackup(options.source);
  const destination = await canonicalLocation(options.destination);
  separatePaths(backup.directory, destination);
  await requireAbsent(destination);
  const siteUrl = backupOriginSchema.parse(options.siteUrl || backup.manifest.sourceSiteUrl);
  // Moving origins must not turn an external image URL into an untracked local media reference.
  validateBackupData(backup.data, siteUrl);
  if (options.expect && options.expect !== backup.fingerprint)
    throw new Error(
      'Backup differs from the reviewed fingerprint. Verify it again before restoring.',
    );
  const summary = { ...report(backup), destination, siteUrl, applied: !!options.apply };
  if (!options.apply) return summary;
  if (!options.expect)
    throw new Error(
      'Applying a restore requires --expect with the fingerprint from a successful verification or dry run.',
    );
  const lease = await acquireDataLease(destination, 'restore');
  try {
    await createIncompleteDirectory(destination, 'restore');
    await mkdir(resolve(destination, 'media'), { mode: 0o700 });
    const entries = new Map(backup.manifest.media.map((item) => [item.id, item]));
    for (const item of backup.data.media) {
      // Re-read and verify the exact bytes being written, guarding changes since inspection.
      const bytes = await readBoundedFile(
        resolve(backup.directory, 'media', `${item.id}.webp`),
        BACKUP_LIMITS.imageBytes,
      );
      matchBytes(bytes, entries.get(item.id)!);
      await writeDurableFile(resolve(destination, 'media', `${item.id}.webp`), bytes);
    }
    await syncDirectory(resolve(destination, 'media'));
    const path = resolve(destination, 'wordpressjs.sqlite');
    // Reserve privately before SQLite creates its schema; umask must not expose the owner hash.
    const file = await open(path, 'wx', 0o600);
    await file.close();
    restoreBackupDatabase(path, backup.data, siteUrl);
    const database = await open(path, constants.O_RDONLY);
    try {
      await database.sync();
    } finally {
      await database.close();
    }
    await completeDirectory(destination);
    return summary;
  } finally {
    await lease.release();
  }
}
