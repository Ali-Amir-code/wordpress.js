# ADR 0006: Portable backups and verified restoration

Status: accepted. Date: 2026-11-28.

## Scope

Provide an operator CLI for complete single-site backups, verification, dry-run restoration and restoration into a **new** data directory. Cutover is an explicit service stop and `DATA_DIR` change after a successful rehearsal. Never overwrite a running or existing installation. An admin download/restore interface, scheduled backups, encryption, remote storage and content merging are separate work.

## Portable format

Version 1 is a directory containing `manifest.json`, `site.json` and `media/<uuid>.webp`. The manifest records the format/database versions, source origin, creation time, and SHA-256/byte count of every payload. The logical JSON includes the owner and password hash, settings, draft and published content, counters/timestamps, retained versions, navigation, redirects and the complete active image catalog. Sessions, installation keys, environment files, arbitrary files, SQL and executable code are excluded. Protect the bundle like a password database; hashes detect corruption, not authenticity or malicious replacement.

Validate strict, bounded schemas, relationships, unique identifiers/slugs, publication history, media dimensions/references and every file before reporting success. Restore rebuilds a fresh schema using application-owned SQL and bound values. It reconstructs media references from validated documents. Unsupported versions, incomplete media operations, missing/extra files, links, corrupt images and limits fail closed. External image URLs remain URLs; the tool never downloads them.

## Consistency and recovery

The server and backup CLI share an exclusive local data-directory lease. Backups require the service to be stopped; a SQLite read transaction provides a consistent logical snapshot while the lease prevents cooperating processes from changing image files. This is a single-host/local-disk protocol, not a distributed lock. Older binaries and direct database writers do not participate and must be stopped too. Stale leases are never broken automatically.

Output directories are exclusively created, with a durable incomplete marker before data is written. Files are flushed, checked, and the marker removed only after completion. The server refuses incomplete restores. Failure/interruption leaves the original site and bundle untouched; an unfinished destination is never reused. Operators inspect and remove only the unfinished destination and stale lease, then retry into a fresh directory. This avoids destructive in-place replacement and its rollback windows.

Restoration is a dry run unless `--apply` and the previously verified manifest digest are supplied. Applying revalidates the bundle and copies only checked bytes. Restore preserves owner credentials, private/public separation, identifiers, timestamps, counters and retained history; sessions are empty and a new installation key is generated on the next start. No schema migration or change to the existing site is needed for this module. Backup format 1 accepts database schema 5; older sites must first be upgraded normally with a protected pre-upgrade copy.

## Acceptance

Exercise a complete site with rich and legacy documents, different drafts/publications, menus, redirects, historical and unused media, and an authenticated owner. Verify round trips, restart, old-session rejection, login, publication privacy, history restoration, concurrent/failed operations, corrupt and hostile bundles, resource limits, symlinks, existing destinations and interrupted recovery. Run all existing publishing browser journeys. Document manual cutover, rollback, permissions and limitations before calling this module complete.

## Sources

- [SQLite isolation](https://www.sqlite.org/isolation.html): a read transaction sees a consistent committed snapshot. A database snapshot alone cannot coordinate external image files.
- [SQLite backup techniques](https://www.sqlite.org/backup.html): raw copying of a live database is not the chosen portable export protocol.
- [Node 24 filesystem APIs](https://nodejs.org/docs/latest-v24.x/api/fs.html): exclusive creation, file types, symbolic-link handling and explicit flushing. Filesystem/device durability remains an operating requirement.
