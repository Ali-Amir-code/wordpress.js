# Roadmap

Milestones describe acceptance criteria, not promised dates. The current implementation status is recorded in [HANDOFF.md](HANDOFF.md). The first useful release is a single-site publisher; the long-term vision is deliberately broader.

## M0 — Foundation

- [x] Product scope and researched architecture decisions.
- [x] MIT license, contribution guide and agent instructions.
- [x] Reproducible install, CI, strict type checks and test harness.
- [x] Documented local development and initial implementation handoff.

## M1 — Create, edit, publish

- [x] Token-protected setup, owner login/logout and durable sessions.
- [x] Persistent pages/posts, unique slugs and search/filter in the admin.
- [x] Visual block editor, starter layout and responsive preview.
- [x] Explicit draft save, publish/unpublish and stale-write protection.
- [x] Server-rendered pages, blog index, metadata, sitemap and robots file.
- [x] Site title, description and accent settings.
- [x] Browser journey and tests proving drafts never leak publicly.

## M2 — Practical websites

- [x] Media backend: validated image uploads, size limits, metadata, alt text, transformations, deletion references, storage adapter and upgrade/recovery tests.
- [x] Media workflow: searchable admin library, metadata editing, native-dialog editor picker and browser upload → select → publish journey. Automated accessibility checks cover library/details fixtures; broader review remains in M3.
- [x] Navigation: ordered header/footer menus, content-ID and custom links, selected homepages, private drafts/preview, conflict protection and redirects on published slug changes. Includes upgrade preservation and a browser journey; nested menus and manual redirects remain future work.
- [x] Recoverable content history: bounded page/post versions, comparison and private preview, restoration as draft, conflict protection, retained-image references and upgrade preservation. Includes an editor browser journey; autosave and text-level diffs remain future work.
- [x] Constrained rich text: Text-section paragraphs/headings, inline styles, links, bounded nested lists, semantic rendering, plain-text paste, local undo/redo and private save/publication. Preserves legacy documents and historical snapshots; includes upgrade and browser coverage. Tables, inline media and formatting in other block fields remain future work.
- Content: taxonomy, pagination and scheduled publication.
- Forms: accessible fields, server validation, spam protection, consent/retention controls and delivery retries. No email credentials in browser bundles.
- Theme tokens and reusable patterns: schema validation, migration, preview and safe switching.
- [x] Portable backup/export and restore CLI: versioned logical bundle, complete image library, strict validation/checksums, default dry run, fresh-directory recovery, session invalidation and round-trip/browser tests. Browser controls, content merging, encryption and scheduled/online backups remain future work.

## M3 — Trustworthy beta

- Multi-user roles, invitations, account recovery, session management and audit history.
- Independent threat-model review, dependency audit, abuse tests and security reporting channel.
- Accessibility review targeting WCAG 2.2 AA; keyboard/screen-reader testing of core journeys.
- [x] Backup/restore tooling and verification: stopped-site export, tested restoration, interrupted-operation safeguards and documented manual cutover/rollback. Operators must rehearse their own deployment; automated offsite backups remain future work.
- Continue migration upgrade tests, health/operational guidance and release rollback verification.
- Name/trademark resolution and documented release/support policy.
- Measure a representative content fixture: public payload, response latency, editor responsiveness and content limits. Set budgets from evidence.
- Beta acceptance: install on a fresh machine, create/edit/publish, back up, upgrade and restore without lost content.

## M4 — Extensible platform

- PostgreSQL adapter validated against the same repository contract tests.
- Public content API with stable versioning, API credentials and scope checks.
- Theme/block developer kit, hook contracts, compatibility declarations and sample extensions.
- Define plugin permissions and isolation before offering third-party installation.
- Localization, search, WordPress import tooling and deployment adapters.

## M5 — Ecosystem

Commerce integrations, memberships, agency/multisite tooling, collaboration and opt-in AI assistance. Each requires a separate product/security design. No paid API or hosted dependency is required for the core publishing workflow.

## Good first contributions (after M1)

1. Add a quote block: strict schema, editor fields, accessible rendering, validation tests and documentation.
2. Improve content-list accessibility: keyboard journey and screen-reader labels with regression coverage.
3. Add paginated public blog listings: deterministic ordering, empty states and boundary tests.
4. Extend backup verification fixtures and compatibility documentation; format changes require an ADR and migration tests.
