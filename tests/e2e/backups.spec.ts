import { test, expect } from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import sharp from 'sharp';
import type { ContentEntry } from '@wordpressjs/core';

const execute = promisify(execFile);
test('a verified backup restores a working site, expires old sessions and preserves private drafts through editing and publishing', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  const root = await mkdtemp(resolve(tmpdir(), 'wjs-backup-browser-'));
  const source = resolve(root, 'source'),
    bundle = resolve(root, 'site.wjs-backup'),
    restored = resolve(root, 'restored');
  const origin = 'http://127.0.0.1:3105';
  const key = 'backup-browser-fixture-setup-key-not-for-production';
  let child: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  let logs = '';
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  async function start(directory: string) {
    child = spawn(process.execPath, ['dist/server.mjs'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATA_DIR: directory,
        SETUP_TOKEN: key,
        PORT: '3105',
        HOST: '127.0.0.1',
        SITE_URL: origin,
        ADMIN_ORIGIN: origin,
      },
    });
    child.stdout?.on('data', (data) => {
      logs += data.toString();
    });
    child.stderr?.on('data', (data) => {
      logs += data.toString();
    });
    exited = once(child, 'exit');
    await expect
      .poll(
        async () => {
          if (child?.exitCode !== null) throw new Error(`Test server exited: ${logs}`);
          try {
            return (await request.get('/api/health', { timeout: 500 })).status();
          } catch {
            return 0;
          }
        },
        { timeout: 15000 },
      )
      .toBe(200);
  }
  async function stop() {
    if (!child) return;
    const timer = setTimeout(() => child?.kill('SIGKILL'), 5000);
    child.kill('SIGTERM');
    await exited;
    clearTimeout(timer);
    child = undefined;
  }
  const cli = async (...args: string[]) =>
    JSON.parse((await execute(process.execPath, ['dist/backup.mjs', ...args])).stdout);
  try {
    await start(source);
    await page.goto('/admin/');
    await page.getByLabel('Your name').fill('Morgan Backup');
    await page.getByLabel('Website name').fill('Restored studio');
    await page.getByLabel('Email address').fill('backup-browser@example.test');
    await page.getByLabel('Password', { exact: true }).fill('backup-browser-fixture-password');
    await page.getByLabel('Installation key').fill(key);
    await page.getByRole('button', { name: 'Create my website' }).click();
    await expect(page.getByRole('heading', { name: 'Hello, Morgan.' })).toBeVisible();
    const home = (await (await page.request.get('/api/content')).json()).items[0] as ContentEntry;
    const bytes = await sharp({
      create: { width: 20, height: 10, channels: 3, background: '#385f49' },
    })
      .png()
      .toBuffer();
    const upload = await page.request.post('/api/media', {
      headers: { origin },
      multipart: { file: { name: 'backup-fixture.png', mimeType: 'image/png', buffer: bytes } },
    });
    expect(upload.status()).toBe(201);
    const image = await upload.json();
    const document = {
      ...home.document,
      content: [
        ...home.document.content,
        {
          type: 'MediaImage',
          props: {
            id: 'backup-image',
            asset: {
              id: image.id,
              width: image.width,
              height: image.height,
              alt: 'Restored studio image',
              caption: '',
            },
          },
        },
      ],
    };
    const saved = await page.request.put(`/api/content/${home.id}`, {
      headers: { origin },
      data: {
        title: 'Public backup title',
        slug: home.slug,
        description: '',
        document,
        revision: home.revision,
      },
    });
    expect(saved.status()).toBe(200);
    const published = await page.request.post(`/api/content/${home.id}/publish`, {
      headers: { origin },
      data: { revision: (await saved.json()).revision },
    });
    expect(published.status()).toBe(200);
    const privateDraft = await page.request.put(`/api/content/${home.id}`, {
      headers: { origin },
      data: {
        title: 'Private recovered draft',
        slug: home.slug,
        description: '',
        document,
        revision: (await published.json()).revision,
      },
    });
    expect(privateDraft.status()).toBe(200);
    const publicBefore = await (await request.get('/')).text();
    const cookies = await page.context().cookies();
    const oldCookie = cookies.find((cookie) => cookie.name === 'wjs_session')!;
    await stop();
    const created = await cli(
      'create',
      '--data-dir',
      source,
      '--out',
      bundle,
      '--site-url',
      origin,
    );
    const verified = await cli('verify', '--from', bundle);
    expect(verified.fingerprint).toBe(created.fingerprint);
    const dry = await cli('restore', '--from', bundle, '--to', restored);
    expect(dry.applied).toBe(false);
    await expect(stat(restored)).rejects.toMatchObject({ code: 'ENOENT' });
    await cli(
      'restore',
      '--from',
      bundle,
      '--to',
      restored,
      '--apply',
      '--expect',
      verified.fingerprint,
    );
    expect(await readFile(resolve(restored, 'media', `${image.id}.webp`))).toEqual(
      await readFile(resolve(source, 'media', `${image.id}.webp`)),
    );
    await start(restored);
    expect(
      (
        await request.get('/api/content', {
          headers: { cookie: `${oldCookie.name}=${oldCookie.value}` },
        })
      ).status(),
    ).toBe(401);
    expect(await (await request.get('/')).text()).toBe(publicBefore);
    await page.goto('/admin/');
    await expect(page.getByRole('heading', { name: 'Welcome back.' })).toBeVisible();
    await page.getByLabel('Email address').fill('backup-browser@example.test');
    await page.getByLabel('Password', { exact: true }).fill('backup-browser-fixture-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Hello, Morgan.' })).toBeVisible();
    await page.getByRole('link', { name: 'Open the editor' }).click();
    await expect(page.getByRole('heading', { name: /Your canvas/ })).toBeVisible();
    await page.getByRole('button', { name: 'Page details' }).click();
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Private recovered draft');
    await page.getByLabel('Title', { exact: true }).fill('Published after recovery');
    await page.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Save status' })).toContainText('Draft saved.');
    expect(await (await request.get('/')).text()).not.toContain('Published after recovery');
    await page.getByRole('button', { name: 'Publish changes', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Save status' })).toContainText('Published.');
    await page.goto('/');
    await expect(page).toHaveTitle(/Published after recovery/);
    await expect(page.getByRole('img', { name: 'Restored studio image' })).toBeVisible();
    const history = await page.request.get(`/api/content/${home.id}/revisions`);
    expect(
      (await history.json()).items.some(
        (item: { title: string }) => item.title === 'Private recovered draft',
      ),
    ).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
});
