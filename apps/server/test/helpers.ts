import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { PGlite, types } from '@electric-sql/pglite';
import { type ServerType, serve } from '@hono/node-server';
import { Kysely, PGliteDialect } from 'kysely';
import { createApp } from '../src/app.ts';
import { type Runtime, bootstrap } from '../src/bootstrap.ts';
import { parseConfig } from '../src/config/load.ts';
import { type Db, openDb } from '../src/db/index.ts';
import type { Database } from '../src/db/schema.ts';
import type { Env } from '../src/env.ts';

/** The database the harness runs on: SQLite in memory, or with `TEST_DB=pglite` Postgres in this process (PGlite). */
const TEST_DB = process.env.TEST_DB === 'pglite' ? 'pglite' : 'sqlite';

/** A new in-process Postgres; bigint and numeric come back as numbers, as the server sets up `pg`. */
export function pgliteDb(): Db {
  const pglite = new PGlite({
    parsers: { [types.INT8]: (v: string) => Number(v), [types.NUMERIC]: (v: string) => Number(v) },
  });
  const kysely = new Kysely<Database>({ dialect: new PGliteDialect({ pglite }) });
  return { kind: 'postgres', kysely, pool: null, close: () => kysely.destroy() };
}

/** A new, empty database of the kind `TEST_DB` names. */
export const testDb = (): Db => (TEST_DB === 'pglite' ? pgliteDb() : openDb('sqlite::memory:'));

export const BASE = 'http://localhost:3999';
export const ADMIN = { email: 'admin@test.local', password: 'correct-horse-battery' };

export const BASE_CONFIG = `
site: { title: Test status, timezone: UTC }
groups:
  - name: Web
    monitors:
      - { id: web, name: Website, type: http, url: "http://127.0.0.1:1/", failureThreshold: 2, notify: [teams], autoIncident: true }
      - { id: api, name: API, type: tcp, host: 127.0.0.1, port: 1 }
notifiers:
  - { id: teams, type: teams, webhookUrl: "https://hooks.example/teams" }
auth:
  users:
    - { email: ${ADMIN.email}, name: Admin, password: ${ADMIN.password}, role: admin }
`;

/** Tests read many JSON bodies; a generic `json()` keeps them free of casts. */
export type TestResponse = Omit<Response, 'json'> & { json<T = any>(): Promise<T> };

export interface Harness {
  runtime: Runtime;
  app: ReturnType<typeof createApp>;
  sent: { url: string; body: unknown }[];
  /** Subscriber e-mails, in the order they were sent. */
  mails: { to: string; subject: string; text: string; html: string; headers: Record<string, string> }[];
  /** Makes the next subscriber e-mails fail with this error, until set back to null. */
  failMail: (error: string | null) => void;
  request: (
    path: string,
    init?: RequestInit & { json?: unknown; cookie?: string; token?: string },
  ) => Promise<TestResponse>;
  login: (email?: string, password?: string) => Promise<string>;
  close: () => Promise<void>;
}

async function freePort(): Promise<number> {
  const srv = createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address() as AddressInfo;
  srv.close();
  await once(srv, 'close');
  return port;
}

export interface HarnessOptions {
  db?: Db;
  env?: Partial<Env>;
  /** Answers outbound requests (intel sources, probes); return undefined to fall through to the notifier stub. */
  fetchImpl?: (url: string | URL | Request, init?: RequestInit) => Promise<Response | undefined>;
}

export async function harness(configYaml = BASE_CONFIG, opts: HarnessOptions = {}): Promise<Harness> {
  const port = await freePort();
  const env: Env = {
    port,
    internalUrl: `http://127.0.0.1:${port}`,
    host: '127.0.0.1',
    databaseUrl: 'sqlite::memory:',
    configPath: '/nonexistent/status.yaml',
    pluginsDir: fileURLToPath(new URL('./fixtures/plugins', import.meta.url)),
    webDist: null,
    baseUrl: BASE,
    authSecret: 'test-secret-test-secret-test-secret-1234',
    isProduction: false,
    nvdApiKey: null,
    offline: false,
    githubToken: null,
    mcpEnabled: true,
    ...opts.env,
  };
  const sent: Harness['sent'] = [];
  const mails: Harness['mails'] = [];
  let mailError: string | null = null;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const stubbed = await opts.fetchImpl?.(url, init);
    if (stubbed) return stubbed;
    // Local test servers (version probes) are real; everything else is treated as a notifier call.
    const host = new URL(url instanceof Request ? url.url : String(url)).hostname;
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return fetch(url, init);
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? 'null')) });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const runtime = await bootstrap({
    env,
    config: parseConfig(configYaml, {}),
    db: opts.db ?? testDb(),
    fetchImpl,
    mailTransport: {
      sendMail: async (m) => {
        if (mailError) throw new Error(mailError);
        mails.push({ to: m.to, subject: m.subject, text: m.text, html: m.html, headers: m.headers });
      },
    },
  });
  const app = createApp(runtime);
  // A real listener lets the MCP token check fetch JWKS from this process, like in production.
  const server: ServerType = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' });
  await once(server, 'listening');

  const request: Harness['request'] = (path, init = {}) => {
    const headers = new Headers(init.headers);
    // Like the status page in a browser, unless a test sends another origin.
    if (!headers.has('origin')) headers.set('origin', BASE);
    if (init.json !== undefined) headers.set('content-type', 'application/json');
    if (init.cookie) headers.set('cookie', init.cookie);
    if (init.token) headers.set('authorization', `Bearer ${init.token}`);
    return Promise.resolve(
      app.request(`${BASE}${path}`, {
        ...init,
        headers,
        body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
      }),
    ) as Promise<TestResponse>;
  };

  const login = async (email = ADMIN.email, password = ADMIN.password) => {
    const res = await request('/api/auth/sign-in/email', { method: 'POST', json: { email, password } });
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`);
    return res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
  };

  return {
    runtime,
    app,
    sent,
    mails,
    failMail: (error) => {
      mailError = error;
    },
    request,
    login,
    close: async () => {
      server.close();
      await runtime.stop();
    },
  };
}

/** The `name=value` pairs of a response's Set-Cookie headers, ready for a Cookie header. */
export function cookiesOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

export interface McpTokens {
  clientId: string;
  access_token: string;
  refresh_token?: string;
  scope: string;
}

/**
 * Connects an MCP client the way Claude Code does: dynamic registration, PKCE, sign-in, consent and the
 * code exchange. Returns the tokens.
 */
export async function mcpOAuth(
  h: Harness,
  opts: { scope?: string; email?: string; password?: string } = {},
): Promise<McpTokens> {
  const redirectUri = 'http://127.0.0.1:43210/callback';
  const scope = opts.scope ?? 'openid offline_access status:read';
  const client = await (
    await h.request('/api/auth/oauth2/register', {
      method: 'POST',
      json: {
        client_name: 'test client',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope,
      },
    })
  ).json();
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope,
    state: 'state',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: `${BASE}/mcp`,
  });
  const first = await h.request(`/api/auth/oauth2/authorize?${query}`);
  const login = new URL(first.headers.get('location') ?? '/', BASE);
  const signIn = await h.request('/api/auth/sign-in/email', {
    method: 'POST',
    json: {
      email: opts.email ?? ADMIN.email,
      password: opts.password ?? ADMIN.password,
      oauth_query: login.search.slice(1),
    },
  });
  const cookie = cookiesOf(signIn);
  let next = (await signIn.json()).url as string | null | undefined;
  let code: string | null = null;
  for (let i = 0; i < 5 && next && !code; i++) {
    const u = new URL(next, BASE);
    if (u.origin + u.pathname === redirectUri) code = u.searchParams.get('code');
    else if (u.pathname === '/consent') {
      const consent = await h.request('/api/auth/oauth2/consent', {
        method: 'POST',
        cookie,
        json: { accept: true, oauth_query: u.search.slice(1) },
      });
      next = (await consent.json()).url;
    } else next = (await h.request(u.pathname + u.search, { cookie })).headers.get('location');
  }
  if (!code) throw new Error('the authorization did not return a code');
  const res = await h.request('/api/auth/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }).toString(),
  });
  if (res.status !== 200) throw new Error(`token exchange failed: ${res.status} ${await res.text()}`);
  return { ...(await res.json()), clientId: client.client_id };
}

/** The refresh_token grant of an MCP client. */
export function mcpRefresh(h: Harness, tokens: McpTokens): Promise<TestResponse> {
  return h.request('/api/auth/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      client_id: tokens.clientId,
      resource: `${BASE}/mcp`,
    }).toString(),
  });
}

/** Lists the MCP tools with an OAuth access token or API token; returns the HTTP status. */
export async function mcpStatus(h: Harness, token: string): Promise<number> {
  const res = await h.request('/mcp', {
    method: 'POST',
    token,
    headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    json: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  await res.body?.cancel();
  return res.status;
}

export interface StubIdp {
  discoveryUrl: string;
  /** What the userinfo endpoint answers for the next sign-in. */
  profile: Record<string, unknown>;
  close: () => Promise<void>;
}

/** A minimal OpenID provider: discovery, a token endpoint and userinfo answering `profile`. */
export async function stubIdp(): Promise<StubIdp> {
  let base = '';
  const idp: StubIdp = {
    discoveryUrl: '',
    profile: {},
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
  const server = createHttpServer((req, res) => {
    const reply = (body: unknown) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url ?? '/', base).pathname;
    if (path === '/.well-known/openid-configuration')
      return reply({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        userinfo_endpoint: `${base}/userinfo`,
        id_token_signing_alg_values_supported: ['RS256'],
      });
    if (path === '/token')
      return reply({
        access_token: 'idp-access-token',
        refresh_token: 'idp-refresh-token',
        token_type: 'Bearer',
      });
    if (path === '/userinfo') return reply(idp.profile);
    res.statusCode = 404;
    res.end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  idp.discoveryUrl = `${base}/.well-known/openid-configuration`;
  return idp;
}

/** `BASE_CONFIG` with an OIDC provider `idp`; `mapping` sets its roles and default role. */
export function oidcConfig(
  idp: StubIdp,
  mapping = 'roles: { ops: editor, owners: admin }, defaultRole: none',
): string {
  return `${BASE_CONFIG}  oidc:
    - { id: idp, name: IdP, discoveryUrl: "${idp.discoveryUrl}", clientId: client, clientSecret: secret, ${mapping} }
`;
}

/**
 * Signs in through an OIDC provider with the stub's current profile. Returns the callback's status, where
 * it sends the browser (`/admin`, or `/login?error=…` when refused) and the session cookie (empty when
 * refused).
 */
export async function oidcSignIn(
  h: Harness,
  provider = 'idp',
): Promise<{ status: number; location: string; cookie: string }> {
  const start = await h.request('/api/auth/sign-in/social', {
    method: 'POST',
    json: { provider, callbackURL: '/admin', errorCallbackURL: '/login' },
  });
  if (start.status !== 200) throw new Error(`sign-in did not start: ${start.status} ${await start.text()}`);
  const state = new URL((await start.json()).url).searchParams.get('state');
  const callback = await h.request(`/api/auth/callback/${provider}?code=code&state=${state}`, {
    cookie: cookiesOf(start),
  });
  const cookie = callback.headers
    .getSetCookie()
    .filter((c) => c.startsWith('heartline.session_token=') && !/max-age=0/i.test(c))
    .map((c) => c.split(';')[0])
    .join('; ');
  return { status: callback.status, location: callback.headers.get('location') ?? '', cookie };
}
