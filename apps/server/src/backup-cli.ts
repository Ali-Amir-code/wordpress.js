import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createBackup, restoreBackup, verifyBackup } from './backups';

const help = `WordPressJS backups (Node 24, local disk, one stopped site)

npm run backup -- create --out /private/site.wjs-backup [--data-dir /site/data] [--site-url https://example.com]
npm run backup -- verify --from /private/site.wjs-backup
npm run backup -- restore --from /private/site.wjs-backup --to /site/restored-data [--site-url https://example.com]
npm run backup -- restore --from /private/site.wjs-backup --to /site/restored-data --apply --expect VERIFIED_SHA256

Restore defaults to a dry run. It creates a new directory only with --apply and the verified fingerprint.
Existing destinations are never overwritten. Stop the service before creating a backup.
Bundles contain private content and the owner password hash. Sessions, setup keys and .env are excluded.
See docs/BACKUPS.md for verification, cutover, rollback and interrupted-operation recovery.
`;

try {
  const { positionals, values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      'data-dir': { type: 'string' },
      out: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      'site-url': { type: 'string' },
      apply: { type: 'boolean' },
      expect: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help || !positionals.length) console.log(help);
  else {
    const action = positionals[0];
    const allowed = {
      create: ['data-dir', 'out', 'site-url'],
      verify: ['from'],
      restore: ['from', 'to', 'site-url', 'apply', 'expect', 'dry-run'],
    };
    if (positionals.length !== 1 || !action || !Object.hasOwn(allowed, action))
      throw new Error('Choose create, verify or restore. Use --help for examples.');
    for (const key of Object.keys(values))
      if (!allowed[action as keyof typeof allowed].includes(key))
        throw new Error(`Option --${key} is not supported by ${action}.`);
    const required = (value: string | undefined, name: string) => {
      if (!value?.trim()) throw new Error(`Provide --${name}. Use --help for examples.`);
      return value;
    };
    const root = fileURLToPath(
      new URL(import.meta.url.endsWith('.ts') ? '../../../' : '../', import.meta.url),
    );
    let result;
    if (action === 'create')
      result = await createBackup({
        dataDirectory: resolve(root, values['data-dir'] || process.env.DATA_DIR || 'data'),
        destination: required(values.out, 'out'),
        siteUrl: values['site-url'] || process.env.SITE_URL || 'http://localhost:3000',
      });
    else if (action === 'verify') result = await verifyBackup(required(values.from, 'from'));
    else {
      if (values.apply && values['dry-run'])
        throw new Error('Choose --apply or --dry-run, not both.');
      result = await restoreBackup({
        source: required(values.from, 'from'),
        destination: required(values.to, 'to'),
        apply: values.apply,
        expect: values.expect,
        siteUrl: values['site-url'],
      });
    }
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  const message =
    error instanceof z.ZodError
      ? 'Invalid configuration or unsupported backup fields.'
      : error instanceof SyntaxError
        ? 'A stored JSON document is invalid.'
        : error instanceof Error
          ? error.message
          : 'Unexpected backup failure.';
  console.error(`Backup failed: ${message}`);
  process.exitCode = 1;
}
