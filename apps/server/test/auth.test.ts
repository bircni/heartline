import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.ts';
import { type Harness, BASE_CONFIG, harness, mcpOAuth, mcpRefresh, mcpStatus } from './helpers.ts';

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

describe('AUTH_SECRET', () => {
  it('can change: sign-in works again and MCP clients get new tokens', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'heartline-secret-')), 'status.db');
    const start = (authSecret: string) =>
      harness(BASE_CONFIG, { db: openDb(`sqlite:${file}`), env: { authSecret } });

    h = await start('first-secret-first-secret-first-secret-1');
    const before = await mcpOAuth(h);
    expect(await mcpStatus(h, before.access_token)).toBe(200);
    await h.close();

    h = await start('second-secret-second-secret-second-secret');
    const cookie = await h.login();
    expect((await h.request('/api/v1/me', { cookie })).status).toBe(200);
    expect((await h.request('/api/v1/admin/users', { cookie })).status).toBe(200);
    expect((await h.request('/api/auth/get-session', { cookie })).status).toBe(200);

    // The old signing key is gone; the client refreshes and gets a token signed with a new one.
    const refreshed = await mcpRefresh(h, before);
    expect(refreshed.status).toBe(200);
    expect(await mcpStatus(h, (await refreshed.json()).access_token)).toBe(200);
    expect(await mcpStatus(h, (await mcpOAuth(h)).access_token)).toBe(200);
  });

  it('can change in a rolling restart', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'heartline-secret-')), 'status.db');
    const start = (authSecret: string) =>
      harness(BASE_CONFIG, { db: openDb(`sqlite:${file}`), env: { authSecret } });
    const old = await start('first-secret-first-secret-first-secret-1');
    try {
      await mcpOAuth(old);
      h = await start('second-secret-second-secret-second-secret');
      // A replica still on the old secret signs before it stops: it adds a key the new one cannot read.
      await mcpOAuth(old);
    } finally {
      await old.close();
    }
    expect(await mcpStatus(h, (await mcpOAuth(h)).access_token)).toBe(200);
  });

  it('signs no JWT on every session lookup', async () => {
    h = await harness();
    const cookie = await h.login();
    const res = await h.request('/api/auth/get-session', { cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-auth-jwt')).toBeNull();
  });
});
