import type { Role } from '@heartline/shared';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { mcp } from '@better-auth/mcp';
import { APIError, betterAuth, type BetterAuthOptions } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { symmetricDecrypt } from 'better-auth/crypto';
import { getMigrations } from 'better-auth/db/migration';
import { type Jwk, genericOAuth, jwt } from 'better-auth/plugins';
import type { AppConfig } from '../config/schema.ts';
import type { Db } from '../db/index.ts';
import { type Env, basePathOf, isLoopbackHost } from '../env.ts';
import { type AuditService, SYSTEM } from '../services/audit.ts';
import { log } from '../util/log.ts';
import { OAUTH_SCOPES, isRole, roleFromGroups } from './roles.ts';

export function mcpResource(baseUrl: string): string {
  return `${baseUrl}/mcp`;
}

/**
 * MCP authorization requires an HTTPS resource URL (plain HTTP only on loopback, for development), so
 * MCP and its OAuth provider are off on a plain-HTTP BASE_URL, or when MCP_ENABLED=false.
 */
export function mcpAvailable(env: Pick<Env, 'baseUrl' | 'mcpEnabled'>): boolean {
  if (!env.mcpEnabled) return false;
  const url = new URL(env.baseUrl);
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

/**
 * Roles mapped from OIDC groups at sign-in, keyed by provider and the IdP's subject. They are applied when
 * better-auth creates or updates that account, so only after it decided which user the identity belongs
 * to. `role` is not an input field (users must not set it themselves), so the mapped profile cannot carry it.
 */
const pendingRoles = new Map<string, { role: Role; at: number }>();
const pendingKey = (providerId: string, subject: unknown) => `${providerId}\n${String(subject)}`;

function takePendingRole(providerId: string, accountId: string): Role | undefined {
  const now = Date.now();
  for (const [k, v] of pendingRoles) if (now - v.at > 10 * 60_000) pendingRoles.delete(k);
  const key = pendingKey(providerId, accountId);
  const hit = pendingRoles.get(key);
  pendingRoles.delete(key);
  return hit?.role;
}

export function authOptions(
  env: Env,
  config: AppConfig,
  db: Db,
  extraOrigins: string[] = [],
  liveConfig: () => AppConfig = () => config,
  audit?: AuditService,
) {
  // Under a sub-path (BASE_URL=https://example.com/status) every auth route and page lives below it.
  const prefix = basePathOf(env.baseUrl);
  /** Gives the user of an OIDC account the role its groups map to, once linking has succeeded. */
  const applyPendingRole = async (account: { userId: string; providerId: string; accountId: string }) => {
    const role = takePendingRole(account.providerId, account.accountId);
    if (!role) return;
    const user = await db.kysely
      .selectFrom('user')
      .select(['name', 'role', 'source'])
      .where('id', '=', account.userId)
      .executeTakeFirst();
    // status.yaml decides the role of the users it lists.
    if (!user || user.source === 'config' || user.role === role) return;
    await db.kysely.updateTable('user').set({ role }).where('id', '=', account.userId).execute();
    const provider =
      liveConfig().auth.oidc.find((p) => p.id === account.providerId)?.name ?? account.providerId;
    await audit?.record(
      { kind: 'system', name: provider },
      {
        action: 'user.role',
        entityType: 'user',
        entityId: account.userId,
        summary: `Changed the role of ${user.name} to ${role} (${provider} groups)`,
        detail: { role, provider: account.providerId },
      },
    );
  };
  /**
   * Someone whose groups no longer allow them in tries to sign in: the user linked to that identity loses
   * the sessions, tokens and MCP grants it still has.
   */
  const revokeLinkedUser = async (
    providerId: string,
    providerName: string,
    profile: Record<string, unknown>,
  ) => {
    const subjects = [profile.sub, profile.id].filter((x) => x !== undefined && x !== null).map(String);
    if (!subjects.length) return;
    const linked = await db.kysely
      .selectFrom('account')
      .innerJoin('user', 'user.id', 'account.userId')
      .select(['user.id', 'user.name'])
      .where('account.providerId', '=', providerId)
      .where('account.accountId', 'in', subjects)
      .executeTakeFirst();
    // A retry finds nothing left to revoke and adds no audit entry.
    if (!linked || !(await revokeAccess(db, linked.id))) return;
    await audit?.record(
      { kind: 'system', name: providerName },
      {
        action: 'user.sign_out',
        entityType: 'user',
        entityId: linked.id,
        summary: `Signed ${linked.name} out everywhere: their ${providerName} groups no longer allow them in`,
      },
    );
  };
  return {
    appName: config.site.title,
    baseURL: new URL(env.baseUrl).origin,
    basePath: `${prefix}/api/auth`,
    secret: env.authSecret,
    database: { db: db.kysely, type: db.kind },
    trustedOrigins: [new URL(env.baseUrl).origin, ...extraOrigins],
    // Always on, so auth.local can follow reloads: the hook below refuses password sign-in when it is off.
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 12 },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/sign-in/email' && !liveConfig().auth.local)
          throw new APIError('FORBIDDEN', { message: 'Password sign-in is turned off on this status page.' });
        // Anyone can register a client, and the consent page shows its name.
        const name: unknown = ctx.path === '/oauth2/register' ? ctx.body?.client_name : undefined;
        if (typeof name === 'string' && name.length > MAX_CLIENT_NAME)
          throw new APIError('BAD_REQUEST', {
            error: 'invalid_client_metadata',
            error_description: `client_name must be at most ${MAX_CLIENT_NAME} characters`,
          });
      }),
    },
    // An IdP vouching for an e-mail address must not take over the user that has it here.
    account: { accountLinking: { disableImplicitLinking: true } },
    user: {
      additionalFields: {
        role: { type: 'string', required: false, defaultValue: 'viewer', input: false },
        /** `config` for users from auth.users in status.yaml; they follow the file. */
        source: { type: 'string', required: false, input: false },
      },
    },
    session: { expiresIn: 60 * 60 * 24 * 14, updateAge: 60 * 60 * 24 },
    advanced: {
      cookiePrefix: 'heartline',
      useSecureCookies: env.baseUrl.startsWith('https://'),
      // Below a sub-path the cookies stay there: other apps on the host do not get them, and a heartline
      // below another path has cookies of its own instead of signing this one out.
      defaultCookieAttributes: { path: prefix || '/' },
    },
    // heartline limits these routes per client IP itself (rateLimit.auth). better-auth's own limiter, on in
    // production, ignores trustProxy and puts clients it cannot place into one bucket shared by everyone.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    logger: {
      log: (level: 'debug' | 'info' | 'warn' | 'error' | 'success', message: string, ...args: unknown[]) => {
        // SQLite stores better-auth's string[] columns as JSON text by design; the type-drift warning is noise.
        if (message.includes('has a different type in the database')) return;
        const fields = args.length
          ? { details: args.map((a) => (a instanceof Error ? a.message : a)) }
          : undefined;
        if (level === 'error') log.error(`auth: ${message}`, fields);
        else if (level === 'warn') log.warn(`auth: ${message}`, fields);
        else log.debug(`auth: ${message}`, fields);
      },
    },
    databaseHooks: {
      // Only who signed in matters. The IdP's access and refresh tokens could call its API, so they are not
      // kept. The ID token only names the user; signing out passes it to the IdP's logout as id_token_hint.
      account: {
        create: {
          before: async (account) => ({ data: { ...account, accessToken: null, refreshToken: null } }),
          after: applyPendingRole,
        },
        update: {
          before: async (account) => ({ data: { ...account, accessToken: null, refreshToken: null } }),
          after: applyPendingRole,
        },
      },
      session: {
        create: {
          before: async (session) => {
            const user = await db.kysely
              .selectFrom('user')
              .select('role')
              .where('id', '=', session.userId)
              .executeTakeFirst();
            if (!user || !isRole(user.role))
              throw new APIError('FORBIDDEN', { message: 'Your account has no access to this status page.' });
            return { data: session };
          },
        },
      },
    },
    plugins: [
      ...(mcpAvailable(env)
        ? [
            // Signs the MCP access tokens. The UI never reads a JWT, so none is minted per session lookup.
            jwt({
              disableSettingJwtHeader: true,
              // Keys encrypted with another AUTH_SECRET cannot sign; leaving them out makes better-auth
              // create a new one, also when a replica still on the old secret adds one in a rolling restart.
              adapter: {
                getJwks: async (ctx) => {
                  const keys = await ctx.context.adapter.findMany<Jwk>({ model: 'jwks' });
                  const readable = await Promise.all(
                    keys.map((k) => readableKey(ctx.context.secretConfig, k)),
                  );
                  return keys.filter((_, i) => readable[i]);
                },
              },
            }),
            mcp({
              loginPage: `${prefix}/login`,
              consentPage: `${prefix}/consent`,
              resource: mcpResource(env.baseUrl),
              scopes: ['openid', 'profile', 'email', 'offline_access', ...OAUTH_SCOPES],
              clientRegistrationDefaultScopes: ['openid', 'profile', 'offline_access', 'status:read'],
              clientRegistrationAllowedScopes: [
                'openid',
                'profile',
                'email',
                'offline_access',
                ...OAUTH_SCOPES,
              ],
              allowDynamicClientRegistration: true,
              allowUnauthenticatedClientRegistration: true,
              // CLI clients such as Claude Code register loopback redirect URIs and are native apps.
              clientRegistrationDefaultApplicationType: 'infer',
            }),
            // Client ID Metadata Documents are an MCP registration method; off with MCP.
            cimd({ fetchClientMetadataResource, metadataProfile: 'mcp-2026-07-28' }),
          ]
        : []),
      ...(config.auth.oidc.length
        ? [
            genericOAuth({
              config: config.auth.oidc.map((p) => ({
                providerId: p.id,
                name: p.name,
                discoveryUrl: p.discoveryUrl,
                clientId: p.clientId,
                clientSecret: p.clientSecret,
                scopes: p.scopes,
                pkce: true,
                mapProfileToUser: async (profile: Record<string, unknown>) => {
                  // Role mappings follow status.yaml reloads, and a removed provider signs no one in.
                  // Adding a provider or changing how to reach it needs a restart.
                  const live = liveConfig().auth.oidc.find((x) => x.id === p.id);
                  if (!live)
                    throw new APIError('FORBIDDEN', { message: `Sign-in with ${p.name} is turned off.` });
                  const role = roleFromGroups(live, profile[live.groupsClaim]);
                  if (role === 'none') {
                    await revokeLinkedUser(p.id, p.name, profile);
                    throw new APIError('FORBIDDEN', {
                      message: `Your ${p.name} account is not allowed to sign in here.`,
                    });
                  }
                  // The account is keyed by the OIDC subject, or by `id` for plain OAuth 2 providers.
                  for (const subject of [profile.sub, profile.id])
                    if (subject !== undefined && subject !== null)
                      pendingRoles.set(pendingKey(p.id, subject), { role, at: Date.now() });
                  return {};
                },
              })),
            }),
          ]
        : []),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(
  env: Env,
  config: AppConfig,
  db: Db,
  extraOrigins: string[] = [],
  liveConfig?: () => AppConfig,
  audit?: AuditService,
) {
  return betterAuth(authOptions(env, config, db, extraOrigins, liveConfig, audit));
}

export type Auth = ReturnType<typeof createAuth>;

export async function migrateAuth(env: Env, config: AppConfig, db: Db): Promise<void> {
  const { runMigrations } = await getMigrations(authOptions(env, config, db));
  await runMigrations();
}

/** Whether the current AUTH_SECRET decrypts a stored MCP signing key. */
async function readableKey(
  secret: Parameters<typeof symmetricDecrypt>[0]['key'],
  key: { privateKey: string },
): Promise<boolean> {
  try {
    await symmetricDecrypt({ key: secret, data: JSON.parse(key.privateKey) });
    return true;
  } catch {
    return false;
  }
}

/**
 * The MCP signing key is stored encrypted with AUTH_SECRET. After the secret changed it cannot be read and
 * is no longer used (see the jwt plugin above); this removes it at start. Access tokens signed with the old
 * key stop working, and clients get new ones with their refresh token.
 */
export async function dropUnreadableSigningKeys(auth: Auth): Promise<void> {
  const ctx = await auth.$context;
  const keys = await ctx.adapter.findMany<{ id: string; privateKey: string }>({ model: 'jwks' });
  let dropped = 0;
  for (const key of keys) {
    if (await readableKey(ctx.secretConfig, key)) continue;
    await ctx.adapter.delete({ model: 'jwks', where: [{ field: 'id', value: key.id }] });
    dropped++;
  }
  if (dropped) log.warn('AUTH_SECRET changed: replaced the MCP signing key', { keys: dropped });
}

/**
 * Signs a user out everywhere: ends their sessions and revokes their API tokens and the grants of their MCP
 * clients. Access tokens already issued to MCP clients are short-lived and cannot be refreshed. Returns how
 * many rows it deleted.
 */
export async function revokeAccess(db: Db, userId: string): Promise<number> {
  const results = [
    await db.kysely.deleteFrom('session').where('userId', '=', userId).executeTakeFirst(),
    await db.kysely.deleteFrom('api_tokens').where('user_id', '=', userId).executeTakeFirst(),
  ];
  // The OAuth provider's tables exist once MCP was on. Grants in them come back to life when it is on again.
  const tables = new Set((await db.kysely.introspection.getTables()).map((t) => t.name));
  for (const table of ['oauthRefreshToken', 'oauthAccessToken', 'oauthConsent'] as const)
    if (tables.has(table))
      results.push(await db.kysely.deleteFrom(table).where('userId', '=', userId).executeTakeFirst());
  return results.reduce((n, r) => n + Number(r.numDeletedRows), 0);
}

const MAX_CLIENT_NAME = 100;

/**
 * Deletes OAuth clients that registered more than a day ago and were never allowed: registration is open to
 * anyone, so unused clients would pile up. A client that is still used keeps its consent or tokens.
 */
export async function pruneOAuthClients(db: Db, now = Date.now()): Promise<number> {
  const unused = await db.kysely
    .selectFrom('oauthClient as c')
    .select(['c.clientId', 'c.createdAt'])
    .where(({ exists, not, selectFrom }) =>
      not(
        exists(
          selectFrom('oauthConsent as g')
            .select('g.id')
            .whereRef('g.clientId', '=', 'c.clientId')
            .union(
              selectFrom('oauthRefreshToken as g').select('g.id').whereRef('g.clientId', '=', 'c.clientId'),
            )
            .union(
              selectFrom('oauthAccessToken as g').select('g.id').whereRef('g.clientId', '=', 'c.clientId'),
            ),
        ),
      ),
    )
    .execute();
  const ids = unused
    .filter((c) => new Date(c.createdAt as string | number | Date).getTime() < now - 86_400_000)
    .map((c) => c.clientId);
  for (let i = 0; i < ids.length; i += 500)
    await db.kysely
      .deleteFrom('oauthClient')
      .where('clientId', 'in', ids.slice(i, i + 500))
      .execute();
  return ids.length;
}

/** Clears the IdP tokens that earlier versions kept on OIDC accounts. */
export async function forgetIdpTokens(db: Db): Promise<void> {
  await db.kysely
    .updateTable('account')
    .set({ accessToken: null, refreshToken: null })
    .where((eb) => eb.or([eb('accessToken', 'is not', null), eb('refreshToken', 'is not', null)]))
    .execute();
}

/** Deletes a user with their sessions, API tokens and (through foreign keys) MCP grants. */
export async function removeUser(auth: Auth, db: Db, id: string): Promise<void> {
  const ctx = await auth.$context;
  await ctx.internalAdapter.deleteUserSessions(id);
  await db.kysely.deleteFrom('api_tokens').where('user_id', '=', id).execute();
  await ctx.internalAdapter.deleteUser(id);
}

/**
 * Creates or updates the users listed in status.yaml: role and password follow the config, and a new
 * password ends their sessions. Users that were listed and no longer are, are deleted, unless no admin
 * would be left.
 */
export async function seedUsers(auth: Auth, config: AppConfig, db: Db, audit?: AuditService): Promise<void> {
  const ctx = await auth.$context;
  const listed = new Set(config.auth.users.map((u) => u.email.toLowerCase()));
  const users = await db.kysely
    .selectFrom('user')
    .select(['id', 'name', 'email', 'role', 'source'])
    .execute();
  const gone = users.filter((u) => u.source === 'config' && !listed.has(u.email));
  const adminLeft =
    config.auth.users.some((u) => u.role === 'admin') ||
    users.some((u) => u.role === 'admin' && u.source !== 'config' && !listed.has(u.email));
  for (const u of gone) {
    if (!adminLeft) {
      // More likely a mistake in the file (such as `users` outside `auth`) than a plan to lock everyone out.
      await db.kysely.updateTable('user').set({ source: null }).where('id', '=', u.id).execute();
      log.warn('kept a user removed from status.yaml, as no admin would be left', { email: u.email });
      await audit?.record(SYSTEM, {
        action: 'user.update',
        entityType: 'user',
        entityId: u.id,
        summary: `Kept user ${u.name} <${u.email}>, removed from status.yaml: no admin would be left`,
      });
      continue;
    }
    await removeUser(auth, db, u.id);
    log.info('deleted user removed from status.yaml', { email: u.email });
    await audit?.record(SYSTEM, {
      action: 'user.delete',
      entityType: 'user',
      entityId: u.id,
      summary: `Deleted user ${u.name} <${u.email}>: removed from status.yaml`,
    });
  }
  for (const u of config.auth.users) {
    const email = u.email.toLowerCase();
    const existing = await db.kysely
      .selectFrom('user')
      .select(['id', 'role', 'source'])
      .where('email', '=', email)
      .executeTakeFirst();
    if (!existing) {
      const user = await ctx.internalAdapter.createUser(
        { email, name: u.name, emailVerified: true, role: u.role, source: 'config' },
        { method: 'admin' },
      );
      await ctx.internalAdapter.linkAccount({
        userId: user.id,
        providerId: 'credential',
        accountId: user.id,
        password: await ctx.password.hash(u.password),
      });
      log.info('seeded user from status.yaml', { email, role: u.role });
      continue;
    }
    if (existing.role !== u.role || existing.source !== 'config')
      await db.kysely
        .updateTable('user')
        .set({ role: u.role, source: 'config' })
        .where('id', '=', existing.id)
        .execute();
    const accounts = await ctx.internalAdapter.findAccounts(existing.id);
    const credential = accounts.find((a) => a.providerId === 'credential');
    if (!credential) {
      await ctx.internalAdapter.linkAccount({
        userId: existing.id,
        providerId: 'credential',
        accountId: existing.id,
        password: await ctx.password.hash(u.password),
      });
    } else if (
      !credential.password ||
      !(await ctx.password.verify({ hash: credential.password, password: u.password }))
    ) {
      await ctx.internalAdapter.updatePassword(existing.id, await ctx.password.hash(u.password));
      // Like a password change: whoever signed in with the old one is signed out.
      await ctx.internalAdapter.deleteUserSessions(existing.id);
      log.info('updated seeded user password from status.yaml', { email });
    }
  }
}
