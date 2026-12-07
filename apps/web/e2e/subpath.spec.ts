import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Page, expect, test } from '@playwright/test';

/** The public and the private e2e site again, with BASE_URL below /status (see playwright.config.ts). */
const SITE = 'http://127.0.0.1:3102/status';
const PRIVATE = 'http://127.0.0.1:3103/status';
const ADMIN = { email: 'admin@e2e.local', password: 'e2e-admin-password' };

/** Collects the paths the page requests from the status page's host outside the sub-path. */
function strayRequests(page: Page, site: string): string[] {
  const { host, pathname } = new URL(site);
  const stray: string[] = [];
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (url.host === host && !url.pathname.startsWith(`${pathname}/`)) stray.push(url.pathname);
  });
  return stray;
}

async function signIn(page: Page) {
  await page.getByLabel('E-mail').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

const sessionCookie = async (page: Page, site: string) =>
  (await page.context().cookies(site)).find((c) => c.name.endsWith('session_token'));

test('visitors browse, download and subscribe below the sub-path', async ({ page }) => {
  const stray = strayRequests(page, SITE);
  await page.goto(`${SITE}/`);
  await expect(page.getByRole('heading', { level: 1, name: 'All systems operational' })).toBeVisible({
    timeout: 15_000,
  });
  const report = page.getByRole('link', { name: 'Uptime report (CSV)' });
  await expect(report).toHaveAttribute('href', /^\/status\/api\/v1\/report\.csv\?/);
  const csv = await page.request.get(new URL((await report.getAttribute('href')) ?? '', SITE).href);
  expect(csv.status()).toBe(200);
  expect(await csv.text()).toMatch(/^service,day,/);

  await page.getByRole('button', { name: 'Subscribe' }).click();
  const dialog = page.getByRole('dialog', { name: 'Subscribe to updates' });
  await dialog.getByRole('button', { name: 'Atom / RSS' }).click();
  await expect(dialog.getByText(`${SITE}/api/v1/incidents.atom`, { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('link', { name: /Status API: Operational/ }).click();
  await expect(page).toHaveURL(`${SITE}/services/self-http`);
  await expect(page.getByText('Recent checks')).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export CSV' }).click();
  expect((await download).suggestedFilename()).toMatch(/^self-http-\d+d\.csv$/);

  await page.getByRole('link', { name: 'Incident history' }).click();
  await expect(page).toHaveURL(`${SITE}/incidents`);
  // A deep link loads the app and its assets from below the sub-path as well.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Incidents' })).toBeVisible();
  expect(stray).toEqual([]);
});

test('admins sign in and out below the sub-path and get snippets that include it', async ({ page }) => {
  const stray = strayRequests(page, SITE);
  await page.goto(`${SITE}/`);
  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${SITE}/login`);
  await signIn(page);
  await expect(page).toHaveURL(`${SITE}/admin/monitors`);
  // The session belongs to this site only, not to whatever else runs on the host.
  expect((await sessionCookie(page, SITE))?.path).toBe('/status');

  await page.getByRole('link', { name: 'API tokens' }).click();
  await expect(page.getByText(`claude mcp add --transport http status ${SITE}/mcp`)).toBeVisible();
  await page.getByRole('link', { name: 'Embed & badges' }).click();
  await expect(page.getByText(`<script type="module" src="${SITE}/widget.js"`)).toBeVisible();
  await expect(
    page.frameLocator('iframe[title="Preview of the status frame"]').getByText('All systems operational'),
  ).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: /E2E Admin/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(await sessionCookie(page, SITE)).toBeUndefined();
  expect(stray).toEqual([]);
});

test('the widget on another site reads the status page below the sub-path', async ({ page }) => {
  await page.goto(`${SITE}/login`);
  await signIn(page);
  await expect(page).toHaveURL(/\/admin/);
  const created = await page.request.post(`${SITE}/api/v1/admin/incidents`, {
    data: { title: 'Sub-path incident', message: 'Shown on other sites.', impact: 'degraded', notify: false },
  });
  const { id } = (await created.json()) as { id: string };
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<h1>Some blog</h1><script type="module" src="${SITE}/widget.js"></script>`);
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    const box = page.locator('[data-heartline-widget]');
    await expect(box.getByText('Sub-path incident')).toBeVisible({ timeout: 15_000 });
    await expect(box.getByRole('link', { name: /E2E status/ })).toHaveAttribute(
      'href',
      `${SITE}/incidents/${id}`,
    );
  } finally {
    server.close();
    await page.request.post(`${SITE}/api/v1/admin/incidents/${id}/updates`, {
      data: { status: 'resolved', message: 'Done.', notify: false },
    });
  }
});

test('a private status page below the sub-path returns visitors after signing in', async ({ page }) => {
  await page.goto(`${PRIVATE}/incidents`);
  await expect(page.getByRole('heading', { name: 'Sign in to see the status' })).toBeVisible();
  await page.getByRole('link', { name: 'Sign in' }).last().click();
  await expect(page).toHaveURL(`${PRIVATE}/login?redirect=%2Fincidents`);
  await signIn(page);
  await expect(page).toHaveURL(`${PRIVATE}/incidents`);
  await expect(page.getByRole('heading', { level: 1, name: 'Incidents' })).toBeVisible();
});
