import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.ts';
import { type Harness, type StubIdp, harness, oidcConfig, oidcSignIn, stubIdp } from './helpers.ts';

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
