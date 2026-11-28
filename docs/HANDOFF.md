# Contributor handoff

## Current foundation

The first implementation targets one owner, one website and one Node process. The main journey is setup → edit a starter page → save → publish → change a private draft → republish or unpublish. Pages and posts persist in SQLite; public responses read only published snapshots. There is no public deployment or package release yet.

Use Node 24 and `npm ci`. README.md is the quick start; OPERATIONS.md explains the environment, ports and backup limitations. API.md describes contracts and errors. The project owner selected small businesses/blogs and the MIT license.

## Where to work

- Change the content contract in `packages/core/src/index.ts`.
- Add/adjust visual blocks in `packages/blocks/src/config.tsx` and `index.tsx`; shared public CSS lives beside them.
- Keep data and publication rules in `apps/server/src/repository.ts`; route validation/authentication in `app.ts`.
- Public metadata and the document shell live in `apps/server/src/render.tsx`.
- Admin pages live in `apps/admin/src/main.tsx`; the editor is a separately loaded module in `editor.tsx`.
- Tests run against isolated databases. Browser tests create a temporary installation and clean it up on exit. Test credentials are fixtures only.

## Invariants to preserve

1. Saving a draft must not alter the public title, slug, metadata or content.
2. Every content mutation checks the expected revision; publication is atomic.
3. The server validates all block props against a fixed schema; arbitrary HTML/scripts are unsupported.
4. Setup closes after the first owner; authenticated writes also require the configured origin.
5. Runtime databases and installation keys stay out of Git.
6. Puck uses `no-external.css` so the editor does not depend on a font CDN or relaxed style origins.

## Next useful work

**M2 media library is implemented**; [ADR 0002](decisions/0002-media-library.md) covers the design and [MEDIA.md](MEDIA.md) explains the workflow. Server `media.ts` handles uploads/routes, `media-repository.ts` handles usage/quota and publication validation, and `media-storage.ts` provides local storage. Migration 2 preserves v1 sites. Admin `media.tsx` owns the searchable library, image details and picker; `createBlockConfig` accepts the picker without importing the admin into shared blocks. Tests exercise decoding limits (including APNG), privacy, snapshots, referenced deletion, storage failure/recovery, upgrade preservation and real browser use. Each browser project uses its own temporary installation.

**M2 navigation and homepage selection is implemented**. [ADR 0003](decisions/0003-navigation-and-routing.md) defines ordered links, independent navigation snapshots, homepage routing, canonical URLs and slug-change redirects. `navigation-repository.ts` owns these rules, `packages/core/src/navigation.ts` owns the contract, and migration 3 preserves v2 sites. The lazy-loaded `apps/admin/src/navigation.tsx` owns editing, picking content, private preview and conflict handling. `dialog.tsx` is shared with media. Eight integration tests cover validation, draft privacy, conflicts, routing, history, persistence and upgrades; the navigation browser journey covers the complete owner workflow, keyboard actions, mobile layouts and fixture accessibility. See [NAVIGATION.md](NAVIGATION.md) for user-facing rules and limits.

**M2 recoverable content revision history is implemented**. [ADR 0004](decisions/0004-content-revisions.md) defines retention, safe restoration and media protection; [REVISIONS.md](REVISIONS.md) explains the workflow. `revision-repository.ts` owns snapshots/retention, `revisions.ts` registers private APIs, and the content repository orchestrates atomic mutations. Migration 4 captures existing drafts/publications without changing existing tables. Admin `revisions.tsx` owns the lazy history dialog; `editor.tsx` remounts Puck and resets metadata after restoration. The media library reports retained-version usage and protects those images. Seven integration tests cover scope/privacy, restoration, conflicts, unsafe snapshots, retention, rollback failures, media lifetimes and upgrade/restart preservation. The browser journey exercises comparisons, preview, keyboard focus, mobile layout, unsaved guards, address conflicts, restoration, subsequent editing/publication, stale tabs and pagination.

**M2 constrained rich text is implemented**. [ADR 0005](decisions/0005-constrained-rich-text.md) explains the format, limits and compatibility strategy; [RICH-TEXT.md](RICH-TEXT.md) covers the workflow. Core `rich-text.ts` owns bounded validation and literal legacy conversion; blocks `rich-text.tsx` renders fixed semantic elements. Admin `rich-text-field.tsx` lazy-loads the Tiptap dialog in `rich-text-editor.tsx`. DOM clipboard/drop interception precedes HTML parsing, and a transaction filter validates local edits. Apply text is one Puck change; save/publication remain explicit. Content schemas 1/2 and old/new retained versions coexist. Migration 5 changes only the capability marker and preserves all ten existing tables. Eight additional core/API tests and the fifth browser journey cover formatting, unsafe input, limits, clipboard handling, cancellation, undo/redo, publication, history and preservation.

**M2 portable backup/export and verified restoration is implemented as an operator CLI**. [ADR 0006](decisions/0006-portable-backups.md) defines the logical bundle and recovery protocol; [BACKUPS.md](BACKUPS.md) covers commands, cutover, rollback and interrupted operations. `packages/core/src/backup.ts` owns strict bounded records and relationships through the `@wordpressjs/core/backup` subpath. Server `backup-repository.ts` owns logical snapshots and fresh database reconstruction; `backups.ts` owns checked files/images and dry-run/apply; `data-directory.ts` owns cooperative leases, bounded reads and durable incomplete markers. `backup-cli.ts` is also bundled as `dist/backup.mjs`. No migration or HTTP restore API was added. New tests cover full round trips, privacy, owner login, session invalidation, history sequence preservation, hostile/corrupt files, limits, concurrent processes, failed/interrupted operations and CLI behavior. A sixth browser journey restores a built installation and continues editing/publishing.

Next suggested module: **owner account recovery and session management**. Define authenticated password changes, an operator recovery path, session revocation and tests preventing account takeover before exposing controls. Independent security/accessibility reviews remain separate production release gates. Backup UI, encryption, remote storage and scheduled/online backups should build on the verified format and recovery invariants rather than introducing in-place restoration.

Independent small tasks: accessible quote-block improvements, public blog pagination, and more backup compatibility fixtures. Larger changes need an ADR and the acceptance criteria in ROADMAP.md.

## Known limitations and decisions

- Naming clearance or a distinct final name is unresolved. This is not an official WordPress project.
- No scheduled publishing, roles, recovery/MFA, forms, plugins, themes marketplace, custom content types or commerce.
- Rich text is limited to Text sections. No arbitrary HTML, tables, inline images, custom colors/fonts or rich clipboard import. The editor dialog requires Apply text followed by a page draft save.
- Media storage is local disk with fixed quotas and no original retention or responsive variants. Publication-aware no-store access favors privacy over CDN caching. Pending deletions recover on restart; persistent storage errors need operator attention.
- No compatibility claim for WordPress plugins, PHP themes or exports.
- Content history retains 30 recent versions plus an older current publication. No autosave, manual history cleanup, text-level diff or recovery of pre-upgrade overwritten drafts. Current settings/menus are used in old-version previews. History is not a backup.
- Navigation supports flat menus with 20 links each; automatic mode uses at most six published pages plus Journal. No nested menus or manual redirect editor. Public blog and sitemap queries are not yet paginated.
- Theme settings change the public site immediately; content changes require publication.
- The root admin component should be split into feature modules as features grow. Do not turn this early foundation into a single expanding file.
- Root dependency management is centralized for the initial workspace. Before publishing independent packages, move runtime dependencies into each package and define version/support policies.
- Node SQLite operations are synchronous. No horizontal-scaling or high-traffic performance claim has been validated.
- Backups require a stopped single-host installation and trusted local directories. Format 1 supports schema 5 only, up to 1,000 entries and 32 MiB of site JSON; library limits still apply. Restore creates a new directory, never overwrites the original, and does not switch service configuration. Bundles are sensitive and are not encrypted/signed. Stale leases require explicit operator review.
- Security review, wider accessibility review, deployment-specific recovery rehearsals and load testing remain beta gates. Automated browser accessibility checks cover only the tested fixtures.

## Collaboration workflow

Keep work reviewable and publish documented, tested milestones. For contributions from other people, use pull requests and CI. Update README, roadmap and this handoff when supported behavior changes. Do not claim CI, test, deployment or publishing success unless verified.
