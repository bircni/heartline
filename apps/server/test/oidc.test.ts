import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/load.ts';
import { openDb } from '../src/db/index.ts';
import {
  type Harness,
  type StubIdp,
  ADMIN,
  BASE_CONFIG,
  harness,
  oidcConfig,
  oidcSignIn,
  stubIdp,
} from './helpers.ts';

let h: Harness | null = null;
let idp: StubIdp | null = null;
afterEach(async () => {
  await h?.close();
  await idp?.close();
  h = null;
  idp = null;
});

const idpTokens = (run: Harness) =>
  run.runtime.db.kysely
    .selectFrom('account')
    .select(['accessToken', 'refreshToken'])
    .where('providerId', '=', 'idp')
    .execute();

const roleOf = async (email: string) =>
  (await h?.runtime.db.kysely.selectFrom('user').select('role').where('email', '=', email).executeTakeFirst())
    ?.role;

describe('OIDC sign-in', () => {
  it('keeps no access or refresh token of the IdP', async () => {
    idp = await stubIdp();
    idp.profile = { sub: 'u1', email: 'ops@idp.test', email_verified: true, name: 'Ops', groups: ['ops'] };
    const file = join(await mkdtemp(join(tmpdir(), 'heartline-oidc-')), 'status.db');
    h = await harness(oidcConfig(idp), { db: openDb(`sqlite:${file}`) });
    expect((await oidcSignIn(h)).cookie).not.toBe('');
    expect(await idpTokens(h)).toEqual([{ accessToken: null, refreshToken: null }]);
    // Later sign-ins update the account row.
    expect((await oidcSignIn(h)).cookie).not.toBe('');
    expect(await idpTokens(h)).toEqual([{ accessToken: null, refreshToken: null }]);

    // Tokens kept by an earlier version are cleared at start.
    await h.runtime.db.kysely
      .updateTable('account')
      .set({ accessToken: 'old-access', refreshToken: 'old-refresh' })
      .where('providerId', '=', 'idp')
      .execute();
    await h.close();
    h = await harness(oidcConfig(idp), { db: openDb(`sqlite:${file}`) });
    expect(await idpTokens(h)).toEqual([{ accessToken: null, refreshToken: null }]);
  });
});

describe('OIDC providers', () => {
  it('stop signing users in once removed from status.yaml', async () => {
    idp = await stubIdp();
    h = await harness(oidcConfig(idp));
    idp.profile = { sub: 'u1', email: 'ops@idp.test', email_verified: true, name: 'Ops', groups: ['ops'] };
    expect((await oidcSignIn(h)).cookie).not.toBe('');
    await h.runtime.applyConfig(parseConfig(BASE_CONFIG, {}));
    const refused = await oidcSignIn(h);
    expect(refused).toMatchObject({ status: 403, cookie: '' });
  });
});

describe('OIDC roles', () => {
  it('gives a new user the role of their groups', async () => {
    idp = await stubIdp();
    h = await harness(oidcConfig(idp));
    idp.profile = { sub: 'u1', email: 'ops@idp.test', email_verified: true, name: 'Ops', groups: ['ops'] };
    const { cookie, location } = await oidcSignIn(h);
    expect(location).toBe('/admin');
    expect(await (await h.request('/api/v1/me', { cookie })).json()).toMatchObject({ role: 'editor' });
  });

  it('follows group changes of a linked user, also after their e-mail changed at the IdP', async () => {
    idp = await stubIdp();
    h = await harness(oidcConfig(idp));
    idp.profile = { sub: 'u1', email: 'old@idp.test', email_verified: true, name: 'Ops', groups: ['owners'] };
    await oidcSignIn(h);
    expect(await roleOf('old@idp.test')).toBe('admin');
    idp.profile = { ...idp.profile, email: 'new@idp.test', groups: ['ops'] };
    const { cookie } = await oidcSignIn(h);
    expect(await (await h.request('/api/v1/me', { cookie })).json()).toMatchObject({ role: 'editor' });
    const audit = await h.runtime.audit.list({ entityType: 'user' });
    expect(audit[0]).toMatchObject({ action: 'user.role', actor: { name: 'IdP' } });
  });

  it('leaves the user that has the claimed e-mail alone', async () => {
    idp = await stubIdp();
    h = await harness(oidcConfig(idp));
    const admin = await h.login();
    // Unverified: better-auth refuses to link, but the role used to be written before it decided.
    idp.profile = { sub: 'x1', email: ADMIN.email.toUpperCase(), email_verified: false, groups: ['ops'] };
    expect((await oidcSignIn(h)).cookie).toBe('');
    expect(await roleOf(ADMIN.email)).toBe('admin');
    expect((await h.request('/api/v1/admin/audit', { cookie: admin })).status).toBe(200);
  });

  it('never signs in to an existing user through an IdP e-mail', async () => {
    idp = await stubIdp();
    h = await harness(oidcConfig(idp));
    // Even when the IdP says the address is verified (Gitea does for every active account).
    idp.profile = { sub: 'x1', email: ADMIN.email, email_verified: true, groups: ['ops'] };
    const { cookie, location } = await oidcSignIn(h);
    expect(cookie).toBe('');
    expect(location).toMatch(/^\/login\?error=account_not_linked/);
    expect(await roleOf(ADMIN.email)).toBe('admin');
    const accounts = await h.runtime.db.kysely.selectFrom('account').select('providerId').execute();
    expect(accounts.map((a) => a.providerId)).toEqual(['credential']);
  });
});
