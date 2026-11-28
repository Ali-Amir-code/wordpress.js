import { DatabaseSync } from 'node:sqlite';
import {
  BACKUP_DATABASE_VERSION,
  BACKUP_LIMITS,
  validateBackupData,
  type BackupData,
} from '@wordpressjs/core/backup';
import { MEDIA_LIMITS, type Draft } from '@wordpressjs/core';
import { Repository } from './repository';

export function checkDatabase(db: DatabaseSync) {
  const checks = db.prepare('PRAGMA quick_check').all();
  if (
    checks.length !== 1 ||
    checks[0]?.quick_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').all().length
  )
    throw new Error('Database integrity or references failed verification.');
}

function references(data: BackupData) {
  const content: [string, string, string][] = [],
    revisions: [number, string][] = [];
  const assets = (draft: Draft | null) =>
    new Set(
      draft?.document.content.flatMap((block) =>
        block.type === 'MediaImage' && block.props.asset ? [block.props.asset.id] : [],
      ) || [],
    );
  for (const item of data.content)
    for (const stage of ['draft', 'published'] as const)
      for (const id of assets(item[stage])) content.push([item.id, id, stage]);
  for (const version of data.revisions)
    for (const id of assets(version.snapshot)) revisions.push([version.id, id]);
  return { content, revisions };
}
export function checkReferences(db: DatabaseSync, data: BackupData) {
  const expected = references(data);
  const actual = {
    content: db
      .prepare('SELECT content_id, media_id, stage FROM content_media')
      .all()
      .map((row) => [row.content_id, row.media_id, row.stage]),
    revisions: db
      .prepare('SELECT revision_id, media_id FROM revision_media')
      .all()
      .map((row) => [row.revision_id, row.media_id]),
  };
  for (const key of ['content', 'revisions'] as const)
    if (
      JSON.stringify(actual[key].map((row) => JSON.stringify(row)).sort()) !==
      JSON.stringify(expected[key].map((row) => JSON.stringify(row)).sort())
    )
      throw new Error(
        'Saved media references do not match the content. Repair the source before exporting.',
      );
}

export function readBackupSnapshot(db: DatabaseSync, siteUrl: string): BackupData {
  if (db.prepare('PRAGMA user_version').get()?.user_version !== BACKUP_DATABASE_VERSION)
    throw new Error(
      'Backup format 1 requires database schema 5. Upgrade the site normally before exporting.',
    );
  checkDatabase(db);
  for (const [table, limit] of Object.entries({
    content: BACKUP_LIMITS.content,
    content_revisions: BACKUP_LIMITS.revisions,
    media: MEDIA_LIMITS.libraryItems,
    redirects: BACKUP_LIMITS.redirects,
  })) {
    const count = db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count as number;
    if (count > limit) throw new Error(`Backup exceeds the ${table} record limit.`);
  }
  for (const table of ['users', 'settings', 'navigation'])
    if (db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count !== 1)
      throw new Error('Back up an installed single-owner site with settings and navigation.');
  const bytes = db
    .prepare(
      `SELECT
    coalesce((SELECT sum(length(CAST(draft AS BLOB)) + coalesce(length(CAST(published AS BLOB)), 0)) FROM content), 0) +
    coalesce((SELECT sum(length(CAST(snapshot AS BLOB))) FROM content_revisions), 0) AS bytes`,
    )
    .get()?.bytes as number;
  if (bytes > BACKUP_LIMITS.dataBytes) throw new Error('Site data exceeds the backup byte limit.');
  if (db.prepare("SELECT 1 FROM media WHERE state != 'active' LIMIT 1").get())
    throw new Error(
      'Media operations are unfinished. Start the site to recover them, stop it, and retry.',
    );
  const owner = db
    .prepare('SELECT id, name, email, password_hash AS passwordHash FROM users')
    .get();
  const settings = db.prepare('SELECT value, revision FROM settings').get()!;
  const navigation = db
    .prepare('SELECT draft, published, revision, published_at AS publishedAt FROM navigation')
    .get()!;
  const data = validateBackupData(
    {
      owner,
      settings: { ...settings, value: JSON.parse(settings.value as string) },
      navigation: {
        ...navigation,
        draft: JSON.parse(navigation.draft as string),
        published: JSON.parse(navigation.published as string),
      },
      content: db
        .prepare(
          'SELECT id, kind, draft, published, revision, created_at AS createdAt, updated_at AS updatedAt, published_at AS publishedAt FROM content ORDER BY id',
        )
        .all()
        .map((row) => ({
          ...row,
          draft: JSON.parse(row.draft as string),
          published: row.published === null ? null : JSON.parse(row.published as string),
        })),
      revisions: db
        .prepare(
          'SELECT id, content_id AS contentId, content_revision AS revision, event, created_at AS createdAt, snapshot, current_publication AS isCurrentPublication, restored_from AS restoredFrom FROM content_revisions ORDER BY id',
        )
        .all()
        .map((row) => ({
          ...row,
          snapshot: JSON.parse(row.snapshot as string),
          isCurrentPublication: row.isCurrentPublication === 1,
        })),
      historySequence:
        db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'content_revisions'").get()?.seq ||
        0,
      media: db
        .prepare(
          'SELECT id, title, alt, caption, width, height, bytes, revision, created_at AS createdAt FROM media ORDER BY id',
        )
        .all(),
      redirects: db
        .prepare(
          'SELECT source, content_id AS contentId, created_at AS createdAt FROM redirects ORDER BY source',
        )
        .all(),
    },
    siteUrl,
  );
  checkReferences(db, data);
  return data;
}

export function restoreBackupDatabase(path: string, data: BackupData, siteUrl: string) {
  const repo = new Repository(path, siteUrl);
  try {
    // Only application-owned statements enter SQLite; the bundle carries no SQL or database file.
    repo.transaction(() => {
      const { owner } = data;
      repo.db
        .prepare('INSERT INTO users (id, name, email, password_hash) VALUES (1, ?, ?, ?)')
        .run(owner.name, owner.email, owner.passwordHash);
      repo.db
        .prepare('UPDATE settings SET value = ?, revision = ? WHERE id = 1')
        .run(JSON.stringify(data.settings.value), data.settings.revision);
      const nav = data.navigation;
      repo.db
        .prepare(
          'UPDATE navigation SET draft = ?, published = ?, revision = ?, published_at = ? WHERE id = 1',
        )
        .run(
          JSON.stringify(nav.draft),
          JSON.stringify(nav.published),
          nav.revision,
          nav.publishedAt,
        );
      const image = repo.db.prepare(
        "INSERT INTO media (id, title, alt, caption, width, height, bytes, revision, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')",
      );
      for (const item of data.media)
        image.run(
          item.id,
          item.title,
          item.alt,
          item.caption,
          item.width,
          item.height,
          item.bytes,
          item.revision,
          item.createdAt,
        );
      const content = repo.db.prepare(
        'INSERT INTO content (id, kind, draft, published, revision, created_at, updated_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const item of data.content)
        content.run(
          item.id,
          item.kind,
          JSON.stringify(item.draft),
          item.published && JSON.stringify(item.published),
          item.revision,
          item.createdAt,
          item.updatedAt,
          item.publishedAt,
        );
      const revision = repo.db.prepare(
        'INSERT INTO content_revisions (id, content_id, content_revision, event, created_at, snapshot, current_publication, restored_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const item of data.revisions)
        revision.run(
          item.id,
          item.contentId,
          item.revision,
          item.event,
          item.createdAt,
          JSON.stringify(item.snapshot),
          Number(item.isCurrentPublication),
          item.restoredFrom,
        );
      repo.db.prepare("DELETE FROM sqlite_sequence WHERE name = 'content_revisions'").run();
      repo.db
        .prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('content_revisions', ?)")
        .run(data.historySequence);
      const redirect = repo.db.prepare(
        'INSERT INTO redirects (source, content_id, created_at) VALUES (?, ?, ?)',
      );
      for (const item of data.redirects) redirect.run(item.source, item.contentId, item.createdAt);
      const refs = references(data);
      const contentRef = repo.db.prepare(
        'INSERT INTO content_media (content_id, media_id, stage) VALUES (?, ?, ?)',
      );
      for (const row of refs.content) contentRef.run(...row);
      const revisionRef = repo.db.prepare(
        'INSERT INTO revision_media (revision_id, media_id) VALUES (?, ?)',
      );
      for (const row of refs.revisions) revisionRef.run(...row);
      checkDatabase(repo.db);
      checkReferences(repo.db, data);
      if (repo.db.prepare('SELECT count(*) AS count FROM sessions').get()?.count !== 0)
        throw new Error('Restored sessions must be empty.');
    });
    const actual = readBackupSnapshot(repo.db, siteUrl);
    if (JSON.stringify(actual) !== JSON.stringify(data))
      throw new Error('Restored data failed round-trip verification.');
    repo.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    repo.close();
  }
}
