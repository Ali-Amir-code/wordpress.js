import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  readdir,
  rm,
  stat,
  symlink,
  link,
  unlink,
  truncate,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import sharp from 'sharp';
import {
  defaultNavigation,
  emptyDocument,
  mediaSelection,
  richTextFromPlainText,
  type Draft,
} from '@wordpressjs/core';
import { BACKUP_LIMITS, validateBackupData, type BackupData } from '@wordpressjs/core/backup';
import { createBackup, verifyBackup, restoreBackup } from '../apps/server/src/backups';
import { readBackupSnapshot } from '../apps/server/src/backup-repository';
import {
  acquireDataLease,
  assertDataReady,
  INCOMPLETE_FILE,
} from '../apps/server/src/data-directory';
import { Repository } from '../apps/server/src/repository';
import { buildApp } from '../apps/server/src/app';
import { hashPassword, tokenHash } from '../apps/server/src/auth';
import { LocalMediaStorage } from '../apps/server/src/media-storage';

const origin = 'http://localhost:3000';
const password = 'backup-fixture-password-only';
const oldSession = 'backup-fixture-session-only';
const ownerHash = hashPassword(password);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const execute = promisify(execFile);
const draft = (title: string, slug = 'home'): Draft => ({
  title,
  slug,
  description: 'Fixture description',
  document: {
    ...emptyDocument(),
    schemaVersion: 1,
    content: [{ type: 'Text', props: { id: 'story', heading: '', text: title } }],
  },
});
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), 'wjs-backup-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = resolve(root, 'source'),
    bundle = resolve(root, 'site.wjs-backup'),
    target = resolve(root, 'restored');
  await mkdir(source, { mode: 0o700 });
  const dbPath = resolve(source, 'wordpressjs.sqlite');
  const repo = new Repository(dbPath, origin);
  const storage = new LocalMediaStorage(resolve(source, 'media'));
  const image = async (title: string) => {
    const bytes = await sharp({
      create: { width: 4, height: 3, channels: 3, background: '#326a50' },
    })
      .webp()
      .toBuffer();
    const id = randomUUID();
    repo.media.reserve(id, { title, alt: title, caption: '' }, 4, 3, bytes.length);
    await storage.write(id, bytes);
    return repo.media.activate(id);
  };
  const [historic, live, privateImage, unused] = await Promise.all(
    ['Historic', 'Live', 'Private', 'Unused'].map(image),
  );
  const withImage = (value: Draft, item: NonNullable<typeof historic>): Draft => ({
    ...value,
    document: {
      ...value.document,
      content: [
        ...value.document.content,
        { type: 'MediaImage', props: { id: 'image', asset: mediaSelection(item) } },
      ],
    },
  });
  const home = repo.setup(
    'Backup Owner',
    'backup@example.test',
    await ownerHash,
    'Backup fixture',
    withImage(draft('Earlier story'), historic!),
  );
  repo.publish(home.id, repo.get(home.id).revision, true);
  repo.save(home.id, withImage(draft('Public story', 'studio'), live!), repo.get(home.id).revision);
  repo.publish(home.id, repo.get(home.id).revision, true);
  const rich = withImage(draft('PRIVATE draft only', 'private-studio'), privateImage!);
  rich.document.schemaVersion = 2;
  const text = rich.document.content[0]!;
  if (text.type === 'Text') text.props.text = richTextFromPlainText('PRIVATE formatted work');
  repo.save(home.id, rich, repo.get(home.id).revision);
  const post = repo.create('post', draft('Journal post', 'first-post'));
  repo.publish(post.id, repo.get(post.id).revision, true);
  const nav = defaultNavigation();
  nav.homepageId = home.id;
  nav.header = {
    mode: 'custom',
    items: [{ id: randomUUID(), type: 'content', contentId: home.id, label: 'Studio' }],
  };
  nav.footer.items = [
    { id: randomUUID(), type: 'content', contentId: post.id, label: 'Journal post' },
  ];
  repo.navigation.save(nav, 1);
  repo.navigation.publish(2);
  repo.navigation.save({ ...nav, footer: { ...nav.footer, text: 'PRIVATE navigation' } }, 3);
  repo.addSession(tokenHash(oldSession), Date.now() + 1000000);
  // Sequence high-water marks must survive even when older history has been pruned.
  repo.db.prepare("UPDATE sqlite_sequence SET seq = 1000 WHERE name = 'content_revisions'").run();
  const snapshot = readBackupSnapshot(repo.db, origin);
  const rows = () =>
    Object.fromEntries(
      [
        'users',
        'sessions',
        'settings',
        'content',
        'media',
        'content_media',
        'navigation',
        'redirects',
        'content_revisions',
        'revision_media',
        'sqlite_sequence',
      ].map((name) => [name, repo.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]),
    );
  const before = rows();
  repo.close();
  await writeFile(resolve(source, 'setup-token.txt'), 'fixture-setup-secret-not-exported');
  await writeFile(resolve(source, '.env'), 'fixture-config-not-exported');
  const create = () =>
    createBackup({ dataDirectory: source, destination: bundle, siteUrl: origin });
  const appOptions = (directory: string) => ({
    databasePath: resolve(directory, 'wordpressjs.sqlite'),
    setupToken: 'backup-test-setup-token-not-for-real-use',
    siteUrl: origin,
    adminOrigin: origin,
    stylesheetPath: resolve('packages/blocks/src/styles.css'),
    rateLimit: false,
  });
  return {
    root,
    source,
    bundle,
    target,
    dbPath,
    snapshot,
    before,
    home,
    post,
    historic: historic!,
    live: live!,
    privateImage: privateImage!,
    unused: unused!,
    create,
    appOptions,
  };
}

async function rewriteData(bundle: string, change: (data: BackupData) => void) {
  const data = JSON.parse(await readFile(resolve(bundle, 'site.json'), 'utf8')) as BackupData;
  change(data);
  const bytes = Buffer.from(JSON.stringify(data) + '\n');
  await writeFile(resolve(bundle, 'site.json'), bytes);
  const manifest = JSON.parse(await readFile(resolve(bundle, 'manifest.json'), 'utf8'));
  manifest.data = { bytes: bytes.length, sha256: sha(bytes) };
  await writeFile(resolve(bundle, 'manifest.json'), JSON.stringify(manifest));
}

test('complete backup verifies and round-trips drafts, publications, history, navigation, redirects, unused images and owner login', async (t) => {
  const f = await fixture(t);
  const created = await f.create();
  assert.equal(created.images, 4);
  assert.equal(created.content, 2);
  assert.equal(created.published, 2);
  assert.equal(created.fingerprint, (await verifyBackup(f.bundle)).fingerprint);
  assert.deepEqual((await readdir(f.bundle)).sort(), ['manifest.json', 'media', 'site.json']);
  const saved = JSON.parse(await readFile(resolve(f.bundle, 'site.json'), 'utf8'));
  assert.equal(saved.sessions, undefined);
  assert.equal(saved.owner.passwordHash, await ownerHash);
  const source = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    for (const [table, rows] of Object.entries(f.before))
      assert.deepEqual(source.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(), rows);
  } finally {
    source.close();
  }
  const dryRun = await restoreBackup({ source: f.bundle, destination: f.target });
  assert.equal(dryRun.applied, false);
  await assert.rejects(stat(f.target), { code: 'ENOENT' });
  await restoreBackup({
    source: f.bundle,
    destination: f.target,
    apply: true,
    expect: dryRun.fingerprint,
  });
  const restored = new Repository(resolve(f.target, 'wordpressjs.sqlite'), origin);
  try {
    assert.deepEqual(readBackupSnapshot(restored.db, origin), f.snapshot);
    assert.equal(restored.session(tokenHash(oldSession)), undefined);
    assert.equal(restored.media.get(f.historic.id).revisionUses > 0, true);
    assert.equal(restored.media.get(f.unused.id).draftUses, 0);
  } finally {
    restored.close();
  }
  for (const item of f.snapshot.media)
    assert.deepEqual(
      await readFile(resolve(f.target, 'media', `${item.id}.webp`)),
      await readFile(resolve(f.source, 'media', `${item.id}.webp`)),
    );
  await assert.rejects(stat(resolve(f.target, 'setup-token.txt')), { code: 'ENOENT' });
  const app = await buildApp(f.appOptions(f.target));
  try {
    assert.equal((await app.inject({ url: '/api/setup/status' })).json().needsSetup, false);
    assert.equal(
      (await app.inject({ url: '/api/content', headers: { cookie: `wjs_session=${oldSession}` } }))
        .statusCode,
      401,
    );
    const publicPage = await app.inject({ url: '/' });
    assert.match(publicPage.body, /Public story/);
    assert.doesNotMatch(publicPage.body, /PRIVATE/);
    assert.equal((await app.inject({ url: '/home' })).headers.location, '/');
    for (const image of [f.privateImage, f.historic, f.unused])
      assert.equal((await app.inject({ url: image.url })).statusCode, 404);
    assert.equal((await app.inject({ url: f.live.url })).statusCode, 200);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin, 'content-type': 'application/json' },
      payload: { email: 'backup@example.test', password },
    });
    assert.equal(login.statusCode, 200, login.body);
    const cookie = login.cookies.map((item) => `${item.name}=${item.value}`).join('; ');
    const version = f.snapshot.revisions.find((item) => item.contentId === f.home.id)!;
    const response = await app.inject({
      method: 'POST',
      url: `/api/content/${f.home.id}/revisions/${version.id}/restore`,
      headers: { origin, cookie, 'content-type': 'application/json' },
      payload: { revision: f.snapshot.content.find((item) => item.id === f.home.id)!.revision },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().document.schemaVersion, 1);
    assert.doesNotMatch((await app.inject({ url: '/' })).body, /Earlier story|PRIVATE/);
    const history = (
      await app.inject({ url: `/api/content/${f.home.id}/revisions`, headers: { cookie } })
    ).json();
    assert.ok(history.items[0].id > 1000);
  } finally {
    await app.close();
  }
  const restarted = await buildApp(f.appOptions(f.target));
  try {
    assert.match((await restarted.inject({ url: '/' })).body, /Public story/);
  } finally {
    await restarted.close();
  }
});

test('restore requires the reviewed fingerprint, refuses every existing destination and never alters the source', async (t) => {
  const f = await fixture(t);
  const result = await f.create();
  await assert.rejects(
    restoreBackup({ source: f.bundle, destination: f.target, apply: true }),
    /requires --expect/,
  );
  await assert.rejects(
    restoreBackup({ source: f.bundle, destination: f.target, apply: true, expect: '0'.repeat(64) }),
    /differs/,
  );
  await assert.rejects(stat(f.target), { code: 'ENOENT' });
  await mkdir(f.target);
  for (const destination of [f.target, f.source, f.bundle])
    await assert.rejects(
      restoreBackup({ source: f.bundle, destination, apply: true, expect: result.fingerprint }),
      /already exists|separate/,
    );
  await assert.rejects(f.create(), /already exists/);
  assert.deepEqual(await readdir(f.target), []);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    assert.deepEqual(readBackupSnapshot(db, origin), f.snapshot);
  } finally {
    db.close();
  }
});

test('corruption, unsupported formats, incomplete bundles and unexpected files are rejected', async (t) => {
  const f = await fixture(t);
  await f.create();
  const manifestPath = resolve(f.bundle, 'manifest.json'),
    dataPath = resolve(f.bundle, 'site.json');
  const manifest = await readFile(manifestPath),
    data = await readFile(dataPath);
  await writeFile(dataPath, Buffer.concat([data, Buffer.from(' ')]));
  await assert.rejects(verifyBackup(f.bundle), /checksum/);
  await writeFile(dataPath, data);
  await writeFile(
    manifestPath,
    JSON.stringify({ ...JSON.parse(manifest.toString()), version: 999 }),
  );
  await assert.rejects(verifyBackup(f.bundle), /unsupported/);
  await writeFile(manifestPath, manifest);
  for (const name of [INCOMPLETE_FILE, 'payload.sql']) {
    await writeFile(resolve(f.bundle, name), 'test');
    await assert.rejects(verifyBackup(f.bundle), /unexpected|incomplete/);
    await unlink(resolve(f.bundle, name));
  }
  const image = resolve(f.bundle, 'media', `${f.live.id}.webp`);
  const bytes = await readFile(image);
  await writeFile(image, bytes.subarray(0, bytes.length - 1));
  await assert.rejects(verifyBackup(f.bundle), /checksum/);
  await unlink(image);
  await assert.rejects(verifyBackup(f.bundle), /missing/);
  await assert.rejects(stat(f.target), { code: 'ENOENT' });
});

test('recomputed checksums do not bypass content, relationship, history and image validation', async (t) => {
  const f = await fixture(t);
  await f.create();
  const original = await readFile(resolve(f.bundle, 'site.json'));
  const mutations: ((data: BackupData) => void)[] = [
    (data) => {
      (data as unknown as Record<string, unknown>).sql = 'DROP TABLE users';
    },
    (data) => {
      data.owner.passwordHash = 'unbounded-hash';
    },
    (data) => {
      data.content.push(structuredClone(data.content[0]!));
    },
    (data) => {
      data.content[0]!.draft.document.schemaVersion = 99 as 2;
    },
    (data) => {
      data.content[0]!.draft.document.content = [
        {
          type: 'Text',
          props: {
            id: 'unsafe',
            heading: '',
            text: {
              version: 1,
              type: 'doc',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: 'bad',
                      marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
                    },
                  ],
                },
              ],
            },
          },
        },
      ];
    },
    (data) => {
      data.media.pop();
    },
    (data) => {
      data.revisions[0]!.contentId = randomUUID();
    },
    (data) => {
      data.historySequence = 0;
    },
    (data) => {
      data.revisions.find((item) => item.isCurrentPublication)!.snapshot.title =
        'Wrong publication';
    },
    (data) => {
      data.navigation.published.homepageId = data.content.find((item) => item.kind === 'post')!.id;
    },
    (data) => {
      data.redirects[0]!.source = '//evil.example';
    },
    (data) => {
      data.media[0]!.width += 1;
    },
  ];
  for (const mutate of mutations) {
    await writeFile(resolve(f.bundle, 'site.json'), original);
    await rewriteData(f.bundle, mutate);
    await assert.rejects(verifyBackup(f.bundle), /Invalid backup|inventory|dimensions|invalid/);
  }
  await writeFile(resolve(f.bundle, 'site.json'), original);
  await rewriteData(f.bundle, () => {});
  const path = resolve(f.bundle, 'media', `${f.unused.id}.webp`);
  const corrupt = Buffer.alloc(f.unused.bytes, 65);
  await writeFile(path, corrupt);
  const manifestPath = resolve(f.bundle, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.media.find((item: { id: string }) => item.id === f.unused.id).sha256 = sha(corrupt);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(verifyBackup(f.bundle), /corrupt/);
});

test('bundle and source paths reject symbolic links, hard links and oversized files', async (t) => {
  const f = await fixture(t);
  await f.create();
  const alias = resolve(f.root, 'alias');
  await symlink(f.bundle, alias);
  await assert.rejects(verifyBackup(alias), /Symbolic/);
  const dataPath = resolve(f.bundle, 'site.json'),
    real = resolve(f.root, 'real.json');
  await writeFile(real, await readFile(dataPath));
  await unlink(dataPath);
  await symlink(real, dataPath);
  await assert.rejects(verifyBackup(f.bundle));
  await unlink(dataPath);
  await link(real, dataPath);
  await assert.rejects(verifyBackup(f.bundle), /standalone/);
  await unlink(dataPath);
  await writeFile(dataPath, '{}');
  await truncate(dataPath, BACKUP_LIMITS.dataBytes + 1);
  await assert.rejects(verifyBackup(f.bundle), /byte limit/);
  await assert.rejects(
    createBackup({
      dataDirectory: f.source,
      destination: resolve(f.source, 'nested'),
      siteUrl: origin,
    }),
    /separate/,
  );
  const media = resolve(f.source, 'media'),
    external = resolve(f.root, 'external-media');
  await mkdir(external);
  await rm(media, { recursive: true });
  await symlink(external, media);
  await assert.rejects(
    createBackup({
      dataDirectory: f.source,
      destination: resolve(f.root, 'second.wjs-backup'),
      siteUrl: origin,
    }),
    /real local directory/,
  );
});

test('record limits and managed-image origins fail closed while valid unpublished menu destinations remain portable', async (t) => {
  const f = await fixture(t);
  const many = structuredClone(f.snapshot);
  many.content = Array.from({ length: BACKUP_LIMITS.content + 1 }, () => many.content[0]!);
  assert.throws(() => validateBackupData(many, origin), /record limit/);
  const local = structuredClone(f.snapshot);
  local.content[0]!.draft.document.content = [
    { type: 'Image', props: { id: 'image', src: '/media/test.webp', alt: '', caption: '' } },
  ];
  assert.throws(() => validateBackupData(local, origin), /Library image/);
  local.content[0]!.draft.document.content = [
    {
      type: 'Image',
      props: { id: 'image', src: 'https://other.example/media/test.webp', alt: '', caption: '' },
    },
  ];
  validateBackupData(local, origin);
  assert.throws(() => validateBackupData(local, 'https://other.example'), /Library image/);
  const repo = new Repository(f.dbPath);
  repo.publish(f.post.id, repo.get(f.post.id).revision, false);
  repo.close();
  const result = await f.create();
  assert.equal(result.published, 1);
  await restoreBackup({
    source: f.bundle,
    destination: f.target,
    apply: true,
    expect: result.fingerprint,
  });
});

test('running servers and competing commands hold the lease; close and failed startup release it', async (t) => {
  const f = await fixture(t);
  const app = await buildApp(f.appOptions(f.source));
  try {
    await assert.rejects(f.create(), /in use/);
    await assert.rejects(buildApp(f.appOptions(f.source)), /in use/);
  } finally {
    await app.close();
  }
  const lease = await acquireDataLease(f.source, 'backup');
  try {
    await assert.rejects(buildApp(f.appOptions(f.source)), /in use/);
  } finally {
    await lease.release();
  }
  const db = new DatabaseSync(f.dbPath);
  db.exec('PRAGMA user_version = 999');
  db.close();
  await assert.rejects(buildApp(f.appOptions(f.source)), /newer/);
  const available = await acquireDataLease(f.source, 'backup');
  await available.release();
});

test('unfinished source media and broken reference indexes cannot produce a successful backup', async (t) => {
  const f = await fixture(t);
  const repo = new Repository(f.dbPath);
  const id = randomUUID();
  repo.media.reserve(id, { title: 'Pending', alt: '', caption: '' }, 1, 1, 1);
  repo.close();
  await assert.rejects(f.create(), /unfinished/);
  await assert.rejects(stat(f.bundle), { code: 'ENOENT' });
  const db = new DatabaseSync(f.dbPath);
  db.prepare('DELETE FROM media WHERE id = ?').run(id);
  db.exec('DELETE FROM content_media');
  db.close();
  await assert.rejects(f.create(), /references do not match/);
  await assert.rejects(stat(f.bundle), { code: 'ENOENT' });
});

test('failed exports retain an incomplete marker and cannot be mistaken for verified backups', async (t) => {
  const f = await fixture(t);
  await unlink(resolve(f.source, 'media', `${f.historic.id}.webp`));
  await assert.rejects(f.create(), /ENOENT/);
  assert.equal(await readFile(resolve(f.bundle, INCOMPLETE_FILE), 'utf8'), 'backup\n');
  await assert.rejects(verifyBackup(f.bundle), /missing|incomplete/);
  await assert.rejects(f.create(), /already exists/);
  const lease = await acquireDataLease(f.source, 'backup');
  await lease.release();
});

test('interrupted operations keep stale leases and incomplete destinations blocked until explicit operator cleanup', async (t) => {
  const f = await fixture(t);
  const script = `import { acquireDataLease, createIncompleteDirectory } from './apps/server/src/data-directory.ts';
    await acquireDataLease(process.argv[1], 'restore');
    await createIncompleteDirectory(process.argv[1], 'restore');
    process.stdout.write('ready\\n'); setInterval(() => {}, 1000);`;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, f.target],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => {
    child.kill('SIGKILL');
  });
  await once(child.stdout, 'data');
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
  await assert.rejects(acquireDataLease(f.target, 'restore'), /stale lease/);
  await unlink(f.target + '.wordpressjs-lock'); // Simulate an operator verifying the process is dead.
  await assert.rejects(buildApp(f.appOptions(f.target)), /incomplete/);
  await assert.rejects(assertDataReady(f.target), /incomplete/);
  const result = await f.create();
  await assert.rejects(
    restoreBackup({
      source: f.bundle,
      destination: f.target,
      apply: true,
      expect: result.fingerprint,
    }),
    /already exists/,
  );
  await rm(f.target, { recursive: true });
  await restoreBackup({
    source: f.bundle,
    destination: f.target,
    apply: true,
    expect: result.fingerprint,
  });
  await assertDataReady(f.target);
});

test('CLI verifies, defaults to dry run, reports actionable errors and requires explicit apply', async (t) => {
  const f = await fixture(t);
  const command = (...args: string[]) =>
    execute(process.execPath, ['--import', 'tsx', 'apps/server/src/backup-cli.ts', ...args]);
  const { stdout: help } = await command('--help');
  assert.match(help, /dry run/);
  await command('create', '--data-dir', f.source, '--out', f.bundle, '--site-url', origin);
  const verified = JSON.parse((await command('verify', '--from', f.bundle)).stdout);
  const dry = JSON.parse((await command('restore', '--from', f.bundle, '--to', f.target)).stdout);
  assert.equal(dry.applied, false);
  await assert.rejects(stat(f.target), { code: 'ENOENT' });
  await assert.rejects(
    command('restore', '--from', f.bundle, '--to', f.target, '--apply'),
    /requires --expect/,
  );
  await assert.rejects(command('verify', '--from', f.bundle, '--apply'), /not supported/);
  await command(
    'restore',
    '--from',
    f.bundle,
    '--to',
    f.target,
    '--apply',
    '--expect',
    verified.fingerprint,
  );
  assert.equal((await stat(resolve(f.target, 'wordpressjs.sqlite'))).mode & 0o777, 0o600);
  assert.equal((await stat(f.target)).mode & 0o777, 0o700);
  assert.equal((await stat(resolve(f.bundle, 'site.json'))).mode & 0o777, 0o600);
});
