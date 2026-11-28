import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['apps/server/src/index.ts'],
  outfile: 'dist/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  external: ['fastify', '@fastify/*', 'react', 'react-dom/*', 'zod', 'sharp'],
});
await build({
  entryPoints: ['apps/server/src/backup-cli.ts'],
  outfile: 'dist/backup.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  external: ['zod', 'sharp'],
});
await copyFile('packages/blocks/src/styles.css', 'dist/site.css');
