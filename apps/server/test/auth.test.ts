import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTH_ROUTES } from '../src/app.ts';
import { restartRequired } from '../src/bootstrap.ts';
import { parseConfig } from '../src/config/load.ts';
import { openDb } from '../src/db/index.ts';
import {
  type Harness,
  ADMIN,
  BASE,
  BASE_CONFIG,
  harness,
  mcpOAuth,
  mcpRefresh,
  mcpStatus,
} from './helpers.ts';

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

describe('better-auth routes', () => {
  it('serves only the routes the UI and MCP use', async () => {
    h = await harness();
    const admin = await h.login();
    await h.request('/api/v1/admin/users', {
      method: 'POST',
      cookie: admin,
      json: { email: 'viewer@test.local', name: 'Viewer', password: 'viewer-password-123', role: 'viewer' },
    });
    const viewer = await h.login('viewer@test.local', 'viewer-password-123');
    const unused: [string, string, unknown?][] = [
      ['POST', '/api/auth/oauth2/create-client', { redirect_uris: ['https://example.com/cb'] }],
      ['POST', '/api/auth/oauth2/update-client', { client_id: 'x', update: {} }],
      ['GET', '/api/auth/oauth2/get-clients'],
      ['POST', '/api/auth/update-user', { name: 'Admin' }],
      ['POST', '/api/auth/change-password', { currentPassword: 'a', newPassword: 'b' }],
      ['POST', '/api/auth/get-access-token', { providerId: 'gitea' }],
      ['POST', '/api/auth/refresh-token', { providerId: 'gitea' }],
      ['GET', '/api/auth/account-info'],
      ['GET', '/api/auth/list-sessions'],
      ['GET', '/api/auth/token'],
      ['POST', '/api/auth/sign-up/email', { email: 'new@example.com', password: 'x'.repeat(12), name: 'x' }],
    ];
    for (const [method, path, json] of unused) {
      const res = await h.request(path, { method, cookie: viewer, json });
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
    const me = await (await h.request('/api/v1/me', { cookie: viewer })).json();
    expect(me.name).toBe('Viewer');

    // OIDC discovery appends its path to the issuer, …/api/auth; the metadata names end-session.
    for (const path of [
      '/api/auth/.well-known/openid-configuration',
      '/api/auth/.well-known/oauth-authorization-server',
    ]) {
      const res = await h.request(path);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      expect((await res.json()).end_session_endpoint).toBe(`${BASE}/api/auth/oauth2/end-session`);
    }
    expect((await h.request('/api/auth/oauth2/end-session')).status).toBe(400);
    expect((await h.request('/api/auth/xwell-known/openid-configuration')).status).toBe(404);

    expect((await h.request('/api/auth/get-session', { cookie: viewer })).status).toBe(200);
    expect((await h.request('/api/auth/sign-out', { method: 'POST', cookie: viewer, json: {} })).status).toBe(
      200,
    );
  });

  it('still exist in better-auth', async () => {
    h = await harness();
    const paths = Object.values(h.runtime.auth.api as Record<string, { path?: string }>).map((e) => e.path);
    for (const route of AUTH_ROUTES) expect(paths).toContain(`/${route}`);
  });
});

const signIn = async () => {
  if (!h) throw new Error('no harness');
  return h.request('/api/auth/sign-in/email', { method: 'POST', json: ADMIN });
};
const withLocal = (local: boolean) => BASE_CONFIG.replace('auth:\n', `auth:\n  local: ${local}\n`);
const provider = (clientId: string, roles = '{}') =>
  `  oidc:\n    - { id: git, name: Git, discoveryUrl: "https://git.example/.well-known/openid-configuration", clientId: ${clientId}, clientSecret: s, roles: ${roles} }\n`;

describe('config reloads', () => {
  it('turn password sign-in off and on without a restart', async () => {
    h = await harness();
    expect((await signIn()).status).toBe(200);
    await h.runtime.applyConfig(parseConfig(withLocal(false), {}));
    const refused = await signIn();
    expect(refused.status).toBe(403);
    expect((await refused.json()).message).toMatch(/turned off/);
    await h.runtime.applyConfig(parseConfig(withLocal(true), {}));
    expect((await signIn()).status).toBe(200);
  });

  it('turn password sign-in on when it was off at start', async () => {
    h = await harness(withLocal(false));
    expect((await signIn()).status).toBe(403);
    await h.runtime.applyConfig(parseConfig(withLocal(true), {}));
    expect((await signIn()).status).toBe(200);
  });

  it('name the settings that need a restart', () => {
    const start = parseConfig(BASE_CONFIG + provider('a'), {});
    expect(restartRequired(start, parseConfig(BASE_CONFIG + provider('a', '{ ops: editor }'), {}))).toEqual(
      [],
    );
    expect(restartRequired(start, parseConfig(withLocal(false) + provider('a'), {}))).toEqual([]);
    expect(restartRequired(start, parseConfig(BASE_CONFIG + provider('b'), {}))).toEqual(['auth.oidc']);
    expect(
      restartRequired(
        start,
        parseConfig(
          BASE_CONFIG.replace('timezone: UTC', 'timezone: UTC, baseUrl: "https://status.example"') +
            provider('a'),
          {},
        ),
      ),
    ).toEqual(['site.baseUrl']);
  });
});

describe('signing a user out everywhere', () => {
  it('ends sessions and revokes API tokens and MCP grants', async () => {
    h = await harness();
    const admin = await h.login();
    const editor = { email: 'editor@test.local', password: 'editor-password-123' };
    const created = await (
      await h.request('/api/v1/admin/users', {
        method: 'POST',
        cookie: admin,
        json: { ...editor, name: 'Editor', role: 'editor' },
      })
    ).json();
    const session = await h.login(editor.email, editor.password);
    const { token } = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie: session,
        json: { name: 'ci', scopes: ['write'], expiresInDays: null },
      })
    ).json();
    const mcp = await mcpOAuth(h, { ...editor, scope: 'openid offline_access status:write' });

    const res = await h.request(`/api/v1/admin/users/${created.id}/sign-out`, {
      method: 'POST',
      cookie: admin,
    });
    expect(res.status).toBe(204);
    expect((await h.request('/api/v1/me', { cookie: session })).status).toBe(204);
    expect((await h.request('/api/v1/admin/monitors', { token })).status).toBe(401);
    expect((await mcpRefresh(h, mcp)).status).toBe(400);
    const audit = await (await h.request('/api/v1/admin/audit?entityType=user', { cookie: admin })).json();
    expect(audit[0]).toMatchObject({ action: 'user.sign_out', entityId: created.id });

    // Signing in again still works, and the admin's own session is untouched.
    expect(
      (await h.request('/api/v1/me', { cookie: await h.login(editor.email, editor.password) })).status,
    ).toBe(200);
    expect((await h.request('/api/v1/me', { cookie: admin })).status).toBe(200);
  });

  it('revokes MCP grants also while MCP is off', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'heartline-mcp-')), 'status.db');
    const start = (mcpEnabled: boolean) =>
      harness(BASE_CONFIG, { db: openDb(`sqlite:${file}`), env: { mcpEnabled } });
    h = await start(true);
    const mcp = await mcpOAuth(h);
    await h.close();

    h = await start(false);
    const admin = await h.login();
    const me = await (await h.request('/api/v1/me', { cookie: admin })).json();
    const res = await h.request(`/api/v1/admin/users/${me.id}/sign-out`, { method: 'POST', cookie: admin });
    expect(res.status).toBe(204);
    await h.close();

    // Turned back on, the client's refresh token is gone.
    h = await start(true);
    expect((await mcpRefresh(h, mcp)).status).toBe(400);
  });

  it('needs an admin', async () => {
    h = await harness();
    const admin = await h.login();
    const { token } = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie: admin,
        json: { name: 'w', scopes: ['write'] },
      })
    ).json();
    const me = await (await h.request('/api/v1/me', { cookie: admin })).json();
    expect((await h.request(`/api/v1/admin/users/${me.id}/sign-out`, { method: 'POST', token })).status).toBe(
      403,
    );
    expect(
      (await h.request('/api/v1/admin/users/nobody/sign-out', { method: 'POST', cookie: admin })).status,
    ).toBe(404);
  });
});

const ED = { email: 'ed@test.local', password: 'editor-password-123' };
const seeded = (password = ED.password) =>
  `${BASE_CONFIG}    - { email: ${ED.email}, name: Ed, password: ${password}, role: editor }\n`;
const users = async (cookie: string) => (await h?.request('/api/v1/admin/users', { cookie }))?.json();

describe('users from status.yaml', () => {
  it('lose all access when removed from the file', async () => {
    h = await harness(seeded());
    const admin = await h.login();
    const session = await h.login(ED.email, ED.password);
    const { token } = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie: session,
        json: { name: 'ci', scopes: ['write'], expiresInDays: null },
      })
    ).json();
    expect((await users(admin)).find((u: { email: string }) => u.email === ED.email)).toMatchObject({
      managed: 'config',
    });

    await h.runtime.applyConfig(parseConfig(BASE_CONFIG, {}));
    expect((await h.request('/api/v1/me', { cookie: session })).status).toBe(204);
    expect((await h.request('/api/v1/admin/monitors', { token })).status).toBe(401);
    await expect(h.login(ED.email, ED.password)).rejects.toThrow(/401/);
    expect((await users(admin)).map((u: { email: string }) => u.email)).toEqual([ADMIN.email]);
    const audit = await (await h.request('/api/v1/admin/audit?entityType=user', { cookie: admin })).json();
    expect(audit[0]).toMatchObject({ action: 'user.delete', actor: { via: 'system' } });
  });

  it('stay when removing them would leave no admin', async () => {
    h = await harness(seeded());
    const { token } = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie: await h.login(),
        json: { name: 'ci', scopes: ['admin'], expiresInDays: null },
      })
    ).json();
    // `users:` slipped out of `auth:`, so the file lists nobody.
    await h.runtime.applyConfig(parseConfig(BASE_CONFIG.replace('auth:\n  users:', 'users:'), {}));
    const admin = await h.login();
    expect((await h.request('/api/v1/admin/monitors', { token })).status).toBe(200);
    // Both stay, managed under Users from now on.
    expect(
      (await users(admin)).map((u: { email: string; managed: string | null }) => [u.email, u.managed]),
    ).toEqual([
      [ADMIN.email, null],
      [ED.email, null],
    ]);
    const audit = await (await h.request('/api/v1/admin/audit?entityType=user', { cookie: admin })).json();
    expect(audit[0]).toMatchObject({ action: 'user.update', actor: { via: 'system' } });
    expect(audit[0].summary).toMatch(/no admin/);

    // Listed again, they follow the file again.
    await h.runtime.applyConfig(parseConfig(seeded(), {}));
    expect((await users(admin)).map((u: { managed: string | null }) => u.managed)).toEqual([
      'config',
      'config',
    ]);
    // With another admin left, removing them deletes them.
    await h.request('/api/v1/admin/users', {
      method: 'POST',
      cookie: admin,
      json: { email: 'ui@test.local', name: 'UI', password: 'ui-password-1234', role: 'admin' },
    });
    await h.runtime.applyConfig(parseConfig(BASE_CONFIG.replace('auth:\n  users:', 'users:'), {}));
    const ui = await h.login('ui@test.local', 'ui-password-1234');
    expect((await users(ui)).map((u: { email: string }) => u.email)).toEqual(['ui@test.local']);
  });

  it('are signed out when their password changes in the file', async () => {
    h = await harness(seeded());
    const session = await h.login(ED.email, ED.password);
    await h.runtime.applyConfig(parseConfig(seeded('a-new-editor-password'), {}));
    expect((await h.request('/api/v1/me', { cookie: session })).status).toBe(204);
    expect(
      (await h.request('/api/v1/me', { cookie: await h.login(ED.email, 'a-new-editor-password') })).status,
    ).toBe(200);
  });

  it('cannot be changed or deleted in the UI', async () => {
    h = await harness(seeded());
    const admin = await h.login();
    const ed = (await users(admin)).find((u: { email: string }) => u.email === ED.email);
    const patch = await h.request(`/api/v1/admin/users/${ed.id}`, {
      method: 'PATCH',
      cookie: admin,
      json: { role: 'viewer' },
    });
    expect(patch.status).toBe(409);
    expect((await patch.json()).error).toMatch(/status\.yaml/);
    expect(
      (await h.request(`/api/v1/admin/users/${ed.id}`, { method: 'DELETE', cookie: admin })).status,
    ).toBe(409);

    // Users added in the UI stay editable, and config reloads leave them alone.
    const added = await (
      await h.request('/api/v1/admin/users', {
        method: 'POST',
        cookie: admin,
        json: { email: 'ui@test.local', name: 'UI', password: 'ui-password-1234', role: 'viewer' },
      })
    ).json();
    expect(added.managed).toBeNull();
    await h.runtime.applyConfig(parseConfig(BASE_CONFIG, {}));
    expect(
      (
        await h.request(`/api/v1/admin/users/${added.id}`, {
          method: 'PATCH',
          cookie: admin,
          json: { role: 'editor' },
        })
      ).status,
    ).toBe(200);
    expect(
      (await h.request(`/api/v1/admin/users/${added.id}`, { method: 'DELETE', cookie: admin })).status,
    ).toBe(204);
  });
});

const register = (clientName: string) =>
  h!.request('/api/auth/oauth2/register', {
    method: 'POST',
    json: {
      client_name: clientName,
      redirect_uris: ['http://127.0.0.1:43210/callback'],
      token_endpoint_auth_method: 'none',
    },
  });

/** A client id that is a metadata URL. */
const url = (i: number) => `https://client.example/mcp/${i}`;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

describe('OAuth clients', () => {
  it('have a name of at most 100 characters', async () => {
    h = await harness();
    const res = await register('x'.repeat(101));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/client_name/);
    expect((await register('x'.repeat(100))).status).toBe(201);
  });

  it('are removed a day after registering when never used', async () => {
    h = await harness();
    const cookie = await h.login();
    const exists = async (id: string) =>
      (await h!.request(`/api/auth/oauth2/public-client?client_id=${id}`, { cookie })).status === 200;
    const unused = (await (await register('unused')).json()).client_id;
    // Allowed once, without a refresh token: the consent keeps it.
    const used = (await mcpOAuth(h, { scope: 'openid status:read' })).clientId;
    const prune = h.runtime.scheduler.housekeepingTasks.find((t) => t.name === 'OAuth clients');

    await prune?.run(Date.now());
    expect([await exists(unused), await exists(used)]).toEqual([true, true]);
    await prune?.run(Date.now() + 2 * 86_400_000);
    expect([await exists(unused), await exists(used)]).toEqual([false, true]);
  });

  it('limit authorization requests that fetch client metadata like sign-ins', async () => {
    h = await harness(`${BASE_CONFIG}rateLimit:\n  auth: { max: 2, window: 1m }\n`);
    const authorize = async (clientId: string) =>
      (
        await h!.request(
          `/api/auth/oauth2/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}`,
        )
      ).status;
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push(await authorize(url(i)));
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.slice(0, 2)).not.toContain(429);
    // Clients registered here are looked up in the database and not limited.
    expect(await authorize('a-registered-client')).not.toBe(429);
  });

  it('limit token, revoke and introspect requests that name a client by URL', async () => {
    h = await harness(`${BASE_CONFIG}rateLimit:\n  auth: { max: 3, window: 1m }\n`);
    const post = (path: string, body: Record<string, string>, authorization?: string) =>
      h!.request(`/api/auth/oauth2/${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(authorization ? { authorization } : {}),
        },
        body: new URLSearchParams(body).toString(),
      });
    const assertion = `${b64({ alg: 'RS256' })}.${b64({ iss: url(2), sub: url(2) })}.c2ln`;
    const statuses = [
      // The client id in the body, in Basic credentials and in a client assertion.
      (
        await post('token', {
          grant_type: 'authorization_code',
          client_id: url(0),
          code: 'c',
          code_verifier: 'v',
        })
      ).status,
      (await post('revoke', { token: 't' }, `Basic ${btoa(`${encodeURIComponent(url(1))}:secret`)}`)).status,
      (
        await post('introspect', {
          token: 't',
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: assertion,
        })
      ).status,
      (await post('token', { grant_type: 'refresh_token', client_id: url(3), refresh_token: 't' })).status,
    ];
    expect(statuses.slice(0, 3)).not.toContain(429);
    expect(statuses[3]).toBe(429);
    // Clients registered here are not limited.
    expect(
      (
        await post('token', {
          grant_type: 'refresh_token',
          client_id: 'a-registered-client',
          refresh_token: 't',
        })
      ).status,
    ).not.toBe(429);
  });
});
