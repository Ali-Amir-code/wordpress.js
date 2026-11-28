# Back up and restore a site

WordPressJS includes operator commands to create and verify a portable backup and restore it into a **new data directory**. Restore is a dry run by default. The original installation is preserved for rollback. Browser restore controls, online/scheduled backups, encryption and remote storage are not implemented.

Use Node 24 on a single host with persistent local storage. The commands need a filesystem that supports exclusive creation, file permissions and file/directory flushing. Network filesystems and multiple containers sharing one data directory are unsupported. Keep another protected copy on a separate device; a backup on the same disk is not disaster recovery.

## What is included

- Owner name, email and password hash. The existing password works after restoration.
- Site settings, private drafts, published snapshots, content IDs, revision counters and timestamps.
- Retained version history, including old plain-text and formatted-text versions.
- Draft and published navigation, homepage selection and historical address redirects.
- The complete active image library, including unused images and images retained only by history.

Sessions, installation keys, `.env`, code, build output and unrelated files are excluded. Restored installations require a new login; the installation key is regenerated on the next start. External image URLs remain URLs, and absolute links are not rewritten when changing domains. Keep your environment configuration separately and check links when moving a site.

**Treat backups as secrets.** They contain unpublished content and a password hash. Output files request mode `0600` and directories `0700`; check that your filesystem actually enforces those permissions. The format is not encrypted or signed. SHA-256 checks detect corruption and changes relative to a reviewed manifest; they do not establish who created a bundle. Only restore backups from a trusted source.

## Create and verify

Stop all processes using the site first. For `npm run dev`, use Ctrl+C and wait for shutdown. For a managed deployment, stop the service and its automatic restarts. The server holds a lease for its data directory, and backup creation refuses to proceed while it is held. Older binaries and direct SQLite tools do not participate in this protocol and must also be stopped.

From the repository root:

```sh
mkdir -m 700 backups
npm run backup -- create --out backups/studio.wjs-backup
npm run backup -- verify --from backups/studio.wjs-backup
```

Choose a new output name each time. The parent directory must already exist. `create` uses `DATA_DIR` and `SITE_URL` from `.env`, defaulting to `data` and `http://localhost:3000`. Override them when needed:

```sh
npm run backup -- create --data-dir /srv/wordpressjs/data --site-url https://example.com --out /private/backups/studio.wjs-backup
```

The source and destination must be separate directories, with neither inside the other. Existing destinations are never overwritten, including empty directories. After a successful backup, restart the original service unless you are proceeding to a restore rehearsal or cutover.

Successful commands print a JSON summary with the manifest `fingerprint`, source origin, date, content/publication/version counts and image count/bytes. They do not print private documents or credentials. Creation independently verifies the output before reporting success. Verification checks all JSON, relationships, checksums, image dimensions and complete image decoding. It does not change the bundle or start a website.

## Rehearse a restoration

First perform a dry run with a new destination whose parent already exists:

```sh
npm run backup -- restore --from backups/studio.wjs-backup --to /srv/wordpressjs/restored-data
```

`--dry-run` is optional; it is already the default. The command validates the complete bundle and destination and reports `applied: false`, without creating that directory. Review the counts and origin. Copy the returned `fingerprint` into the apply command:

```sh
npm run backup -- restore --from backups/studio.wjs-backup --to /srv/wordpressjs/restored-data --apply --expect <verified-fingerprint>
```

Replace `<verified-fingerprint>` with the actual 64-character value; do not include angle brackets. Applying revalidates the backup and rejects a changed fingerprint. It creates a fresh database using validated records, copies checked image bytes, reconstructs reference indexes, verifies the database and logical round trip, and leaves sessions empty. There is no merge or in-place replacement option.

Run a restored instance on a separate port, with both `SITE_URL` and `ADMIN_ORIGIN` set to its test origin. For example, after `npm run build`:

```sh
DATA_DIR=/srv/wordpressjs/restored-data PORT=3200 SITE_URL=http://localhost:3200 ADMIN_ORIGIN=http://localhost:3200 npm start
```

Use a local/test environment for HTTP rehearsals; production requires HTTPS. Check login, public pages, drafts, menus, images, version history and a save/publish cycle. The previous session cookie must not grant access. Avoid editing the rehearsal if you intend to use that exact restored directory for cutover; a second fresh restoration is a better final candidate after experimental edits.

## Cutover and rollback

1. Complete verification and a restore rehearsal. Keep the original directory and a protected copy of the verified bundle.
2. Stop the original service and all writers. Prevent its supervisor from restarting it during cutover.
3. Restore the selected backup into a fresh directory, or use a verified candidate that has not received rehearsal edits.
4. Set `DATA_DIR` to the restored directory and retain the correct public `SITE_URL`/`ADMIN_ORIGIN`. Restart the service and sign in again.
5. Confirm health, public content, image access, private drafts and a saved-version preview before declaring recovery complete.

Restoring intentionally returns the site to the selected backup's state. Changes made afterward are not included. The commands never switch `DATA_DIR`, stop services or remove the old installation for you.

To roll back the cutover, stop the restored service, point `DATA_DIR` back to the retained original directory and restart. Changes made on the restored installation will remain there; they are not merged back. The original directory retains its own session state, so restore-time session invalidation applies to the restored installation only.

When changing domains, pass `--site-url https://new.example` to both the dry run and apply command. This validates media URLs against the destination origin; it does not rewrite URLs or configuration. Configure the same origin when starting the restored server. With no override, restoration validates against the origin recorded in the backup.

## Interrupted operations and stale leases

The lease is a sibling file named `<data-directory>.wordpressjs-lock`. Normal shutdown and handled failures release it. A crash or forced termination can leave it behind. Leases are never removed automatically because a different process, an older binary or a reused process ID could still own the site.

If a command reports a stale/in-use lease, stop the service and supervisor, inspect the lease's host/PID/purpose, and establish that **no process** is using that directory. Only then manually remove that specific lease file. Do not remove a lease held by a running process. A stale lease left by the new destination does not imply the original site's lease is stale.

An interrupted backup/restore may leave a `.wordpressjs-incomplete` marker. Verification rejects incomplete bundles, and the server refuses to open incomplete restores. Do not delete the marker to force startup. Leave the original site and source bundle untouched; inspect the failed destination, then remove only that newly created incomplete directory and retry into a fresh destination. Never point a running service at it. If a directory was created but the first marker write failed, treat that failed destination the same way.

Handled failures also retain incomplete output for diagnosis. A retry never silently reuses it. If the command failed after the final marker was removed, verify the complete backup or inspect/rehearse the restored instance before deciding whether to keep it. Filesystem/device durability still matters despite explicit flushing.

## Format, limits and compatibility

Format 1 contains `manifest.json`, `site.json` and `media/<uuid>.webp`. It contains logical records, not SQL or an imported SQLite file. Unexpected fields/files, symbolic or hard links, malformed content, missing references, duplicate identifiers/addresses, invalid publication history and corrupt images are rejected. Media reference indexes are rebuilt from the validated drafts, publications and retained snapshots.

Limits: 32 MiB for site JSON; 256 KiB for the manifest; 1,000 content entries; 31,000 retained versions with the normal per-entry history limit; 10,000 redirects; 1,000 images totaling 256 MiB and at most 32 MiB per image. Images must be still WebP files within the existing 2,560-pixel dimension limit. Verification processes images one at a time but holds the bounded site JSON in memory. The CLI fails explicitly if an installation exceeds these limits; it does not silently omit records.

Only installed single-owner sites on database schema 5 are supported. There is no database migration in this module. Upgrade older sites through the normal application first, retaining a protected pre-upgrade copy. Unknown backup/database/content versions are rejected. Future format support requires an explicit migration strategy and round-trip tests. Unfinished image operations must be recovered by starting the application before another stopped-site backup attempt.

The production build includes `dist/backup.mjs`. It uses runtime dependencies only:

```sh
node --env-file-if-exists=.env dist/backup.mjs --help
```

The npm command uses the source checkout's `tsx` development dependency. Built and source commands have the same arguments and validation. No backup API is exposed over HTTP. See [ADR 0006](decisions/0006-portable-backups.md) for the design and [operations](OPERATIONS.md) for deployment requirements. These tools do not replace independent security review, wider accessibility review or a complete disaster-recovery plan.
