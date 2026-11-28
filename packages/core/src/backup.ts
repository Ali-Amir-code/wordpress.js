import { z } from 'zod';
import { draftSchema, kindSchema, settingsSchema, slugSchema, type Draft } from './index';
import { MEDIA_LIMITS, mediaMetadataSchema } from './media';
import { navigationSchema } from './navigation';
import { REVISION_LIMIT } from './revisions';

export const BACKUP_LIMITS = {
  manifestBytes: 256 * 1024,
  dataBytes: 32 * 1024 * 1024,
  content: 1000,
  revisions: 1000 * (REVISION_LIMIT + 1),
  redirects: 10000,
  imageBytes: 32 * 1024 * 1024,
} as const;
export const BACKUP_DATABASE_VERSION = 5;
const counter = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER - 1);
const timestamp = z.iso.datetime({ precision: 3 });
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
export const backupOriginSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && url.origin === value;
    } catch {
      return false;
    }
  }, 'Use an http/https origin without credentials, a path or a trailing slash.');
export const backupManifestSchema = z
  .object({
    format: z.literal('wordpressjs-backup'),
    version: z.literal(1),
    databaseVersion: z.literal(BACKUP_DATABASE_VERSION),
    createdAt: timestamp,
    sourceSiteUrl: backupOriginSchema,
    data: z
      .object({
        bytes: z.number().int().min(1).max(BACKUP_LIMITS.dataBytes),
        sha256: checksum,
      })
      .strict(),
    media: z
      .array(
        z
          .object({
            id: z.uuid(),
            bytes: z.number().int().min(1).max(BACKUP_LIMITS.imageBytes),
            sha256: checksum,
          })
          .strict(),
      )
      .max(MEDIA_LIMITS.libraryItems),
  })
  .strict();
export type BackupManifest = z.infer<typeof backupManifestSchema>;

const backupContentSchema = z
  .object({
    id: z.uuid(),
    kind: kindSchema,
    draft: draftSchema,
    published: draftSchema.nullable(),
    revision: counter,
    createdAt: timestamp,
    updatedAt: timestamp,
    publishedAt: timestamp.nullable(),
  })
  .strict();
const backupRevisionSchema = z
  .object({
    id: counter,
    contentId: z.uuid(),
    revision: counter,
    event: z.enum([
      'created',
      'saved',
      'published',
      'restored',
      'unpublished',
      'upgrade-draft',
      'upgrade-publication',
      'archived-publication',
    ]),
    createdAt: timestamp,
    snapshot: draftSchema,
    isCurrentPublication: z.boolean(),
    restoredFrom: counter.nullable(),
  })
  .strict();
const backupMediaSchema = mediaMetadataSchema
  .extend({
    id: z.uuid(),
    width: z.number().int().min(1).max(MEDIA_LIMITS.outputDimension),
    height: z.number().int().min(1).max(MEDIA_LIMITS.outputDimension),
    bytes: z.number().int().min(1).max(BACKUP_LIMITS.imageBytes),
    revision: counter,
    createdAt: timestamp,
  })
  .strict();
export const backupDataSchema = z
  .object({
    owner: z
      .object({
        id: z.literal(1),
        name: z.string().trim().min(1).max(100),
        email: z.email().max(254),
        passwordHash: z.string().regex(/^[a-f0-9]{32}:[a-f0-9]{128}$/),
      })
      .strict(),
    settings: z.object({ value: settingsSchema, revision: counter }).strict(),
    navigation: z
      .object({
        draft: navigationSchema,
        published: navigationSchema,
        revision: counter,
        publishedAt: timestamp.nullable(),
      })
      .strict(),
    content: z.array(backupContentSchema).max(BACKUP_LIMITS.content),
    revisions: z.array(backupRevisionSchema).max(BACKUP_LIMITS.revisions),
    historySequence: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER - 1),
    media: z.array(backupMediaSchema).max(MEDIA_LIMITS.libraryItems),
    redirects: z
      .array(
        z
          .object({
            source: z.string().max(106),
            contentId: z.uuid(),
            createdAt: timestamp,
          })
          .strict(),
      )
      .max(BACKUP_LIMITS.redirects),
  })
  .strict();
export type BackupData = z.infer<typeof backupDataSchema>;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Invalid backup: ${message}`);
}
function unique<T extends { id: string | number }>(items: T[], label: string) {
  const result = new Map(items.map((item) => [item.id, item]));
  check(result.size === items.length, `${label} IDs must be unique.`);
  return result;
}

// Validate relationships as well as individual records; rebuild derived reference tables on restore.
export function validateBackupData(input: unknown, sourceSiteUrl: string): BackupData {
  // Array limits must be checked before Zod walks every nested document.
  check(input && typeof input === 'object', 'site data must be an object.');
  for (const [key, limit] of Object.entries({
    content: BACKUP_LIMITS.content,
    revisions: BACKUP_LIMITS.revisions,
    media: MEDIA_LIMITS.libraryItems,
    redirects: BACKUP_LIMITS.redirects,
  })) {
    const value = (input as Record<string, unknown>)[key];
    check(Array.isArray(value) && value.length <= limit, `${key} exceeds its record limit.`);
  }
  const parsed = backupDataSchema.safeParse(input);
  // Do not echo owner hashes, private content, or attacker-controlled values in errors.
  check(parsed.success, 'site data has invalid or unsupported fields.');
  const data = parsed.data;
  const content = unique(data.content, 'Content'),
    media = unique(data.media, 'Image');
  unique(data.revisions, 'History');
  check(
    data.media.reduce((sum, item) => sum + item.bytes, 0) <= MEDIA_LIMITS.libraryBytes,
    'Image library exceeds its size limit.',
  );
  const origin = backupOriginSchema.parse(sourceSiteUrl);
  function validateDraft(draft: Draft, published = false) {
    for (const block of draft.document.content) {
      if (block.type === 'MediaImage') {
        const asset = block.props.asset;
        check(asset || !published, 'A publication has an empty library image.');
        if (asset) {
          const image = media.get(asset.id);
          check(
            image && image.width === asset.width && image.height === asset.height,
            'An image reference is missing or has different dimensions.',
          );
        }
      }
      if (block.type === 'Image') {
        const url = new URL(block.props.src, origin);
        let path: string;
        try {
          path = decodeURIComponent(url.pathname);
        } catch {
          throw new Error('Invalid backup: malformed image URL.');
        }
        check(
          url.origin !== origin || !path.startsWith('/media/'),
          'Managed images must use Library image blocks.',
        );
      }
    }
  }
  const draftSlugs = new Set<string>(),
    publicSlugs = new Set<string>();
  for (const item of data.content) {
    check(
      (item.published === null) === (item.publishedAt === null),
      'Publication date and snapshot disagree.',
    );
    const slug = `${item.kind}/${item.draft.slug}`;
    check(!draftSlugs.has(slug), 'Draft addresses must be unique.');
    draftSlugs.add(slug);
    validateDraft(item.draft);
    if (item.published) {
      const slug = `${item.kind}/${item.published.slug}`;
      check(!publicSlugs.has(slug), 'Published addresses must be unique.');
      publicSlugs.add(slug);
      validateDraft(item.published, true);
    }
  }
  const counts = new Map<string, number>(),
    publications = new Set<string>();
  for (const version of data.revisions) {
    const item = content.get(version.contentId);
    check(
      item && version.revision <= item.revision,
      'History has an invalid content reference or revision.',
    );
    check(version.id <= data.historySequence, 'History sequence is behind a retained version.');
    check(
      version.restoredFrom === null || version.restoredFrom < version.id,
      'Restoration source must precede its new version.',
    );
    if (version.isCurrentPublication) {
      check(
        !publications.has(item.id) &&
          item.published &&
          JSON.stringify(item.published) === JSON.stringify(version.snapshot),
        'Publication history does not match the public snapshot.',
      );
      publications.add(item.id);
    } else counts.set(item.id, (counts.get(item.id) || 0) + 1);
    validateDraft(version.snapshot, version.isCurrentPublication);
  }
  for (const item of data.content) {
    check(
      publications.has(item.id) === !!item.published,
      'Publication history is missing or unexpected.',
    );
    check((counts.get(item.id) || 0) <= REVISION_LIMIT, 'Too many retained versions for an entry.');
    check(
      data.revisions.some((version) => version.contentId === item.id),
      'Content history is missing.',
    );
  }
  for (const navigation of [data.navigation.draft, data.navigation.published]) {
    if (navigation.homepageId) {
      const home = content.get(navigation.homepageId);
      check(home?.kind === 'page', 'Navigation homepage is missing or is not a page.');
      if (navigation === data.navigation.published)
        check(home.published, 'Published homepage is not published.');
    }
    // Unpublished destinations can legitimately remain in a published menu after unpublishing a page.
    for (const item of [...navigation.header.items, ...navigation.footer.items])
      if (item.type === 'content')
        check(content.has(item.contentId), 'A navigation destination is missing.');
  }
  const redirects = new Set<string>();
  for (const redirect of data.redirects) {
    const item = content.get(redirect.contentId);
    check(item, 'A redirect destination is missing.');
    const prefix = item.kind === 'post' ? '/blog/' : '/';
    check(
      redirect.source.startsWith(prefix) &&
        slugSchema.safeParse(redirect.source.slice(prefix.length)).success,
      'A redirect source is invalid.',
    );
    check(!redirects.has(redirect.source), 'Redirect addresses must be unique.');
    redirects.add(redirect.source);
  }
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  data.content.sort((a, b) => order(a.id, b.id));
  data.media.sort((a, b) => order(a.id, b.id));
  data.revisions.sort((a, b) => a.id - b.id);
  data.redirects.sort((a, b) => order(a.source, b.source));
  return data;
}
