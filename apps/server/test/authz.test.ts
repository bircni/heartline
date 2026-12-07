import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Role, Scope } from '@heartline/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { BASE_CONFIG, type Harness, type TestResponse, harness, mcpOAuth } from './helpers.ts';

/**
 * Who may call each route and MCP tool, checked against anonymous callers, every role and every token
 * scope. Every route the server registers must be listed in ROUTES, so a new one cannot ship without
 * saying who may call it; the matrix then checks that the server agrees.
 */

/**
 * `public`: anyone, also on a private site. `site`: anyone on a public site, signed-in users on a private
 * one. `versions`: like `site` with `site.showVersions`, else signed-in users only (it is off here).
 */
type Access = 'public' | 'site' | 'versions' | Scope;
interface Rule {
  access: Access;
  /** The scope an API token needs instead, or false when no token may call the route. */
  token?: Scope | false;
}

const ROUTES: Record<string, Access | Rule | null> = {
  // Middleware and catch-alls: they answer no request of their own here.
  'ALL /*': null,
  'ALL /api/auth/*': null,
  'ALL /api/v1/*': null,
  'ALL /api/v1/push/*': null,
  'ALL /api/v1/subscribers': null,
  'ALL /api/v2/*': null,
  'ALL /api/*': null,
  // better-auth checks its own routes (auth.test.ts pins which exist); MCP is checked per tool below.
  'GET /api/auth/*': null,
  'POST /api/auth/*': null,
  'GET /.well-known/*': null,
  'HEAD /.well-known/*': null,
  'GET /mcp': null,
  'POST /mcp': null,
  'DELETE /mcp': null,

  'GET /': 'public',
  'GET /healthz': 'public',
  'GET /readyz': 'public',
  'GET /api/v1/openapi.json': 'public',
  'GET /api/docs': 'public',
  // What the sign-in page needs.
  'GET /api/v1/site': 'public',
  'GET /api/v1/version': 'public',
  'GET /api/v1/me': 'public',
  // The push secret is the credential.
  'GET /api/v1/push/:token': 'public',
  'POST /api/v1/push/:token': 'public',
  'PUT /api/v1/push/:token': 'public',
  // The signed token in the e-mail link is the credential.
  'POST /api/v1/subscribers/confirm': 'public',
  'GET /api/v1/subscribers/me': 'public',
  'PATCH /api/v1/subscribers/me': 'public',
  'DELETE /api/v1/subscribers/me': 'public',
  'POST /api/v1/subscribers/unsubscribe': 'public',
  'POST /api/v1/subscribers/manage-link': 'public',

  'POST /api/v1/subscribers': 'site',
  'GET /api/v1/overview': 'site',
  'GET /api/v1/services/:id': 'site',
  'GET /api/v1/services/:id/report.csv': 'site',
  'GET /api/v1/report.csv': 'site',
  'GET /api/v1/incidents': 'site',
  'GET /api/v1/incidents/:id': 'site',
  'GET /api/v1/incidents.rss': 'site',
  'GET /api/v1/incidents.atom': 'site',
  'GET /api/v1/maintenance': 'site',
  'GET /api/v1/maintenance/:id': 'site',
  'GET /api/v1/badge/:id{.+\\.svg}': 'site',
  'GET /api/v2/summary.json': 'site',
  'GET /api/v2/status.json': 'site',
  'GET /api/v2/components.json': 'site',
  'GET /api/v2/incidents.json': 'site',
  'GET /api/v2/incidents/unresolved.json': 'site',
  'GET /api/v2/scheduled-maintenances.json': 'site',
  'GET /api/v2/scheduled-maintenances/upcoming.json': 'site',
  'GET /api/v2/scheduled-maintenances/active.json': 'site',
  'GET /api/v1/software': 'versions',
  'GET /api/v1/services/:id/software': 'versions',
  'GET /api/v1/software/report.csv': 'read',

  'GET /api/v1/admin/monitors': 'read',
  'GET /api/v1/admin/monitors/:id': 'read',
  'POST /api/v1/admin/monitors': 'admin',
  'PUT /api/v1/admin/monitors/:id': 'admin',
  'POST /api/v1/admin/monitors/:id/push-token': 'admin',
  'DELETE /api/v1/admin/monitors/:id': 'admin',
  'POST /api/v1/admin/monitors/:id/run': 'write',
  'POST /api/v1/admin/monitors/:id/pause': 'write',
  'POST /api/v1/admin/monitors/:id/software/refresh': 'write',
  'GET /api/v1/admin/groups': 'read',
  'POST /api/v1/admin/groups': 'admin',
  'PUT /api/v1/admin/groups/order': 'admin',
  'PUT /api/v1/admin/groups/:id': 'admin',
  'DELETE /api/v1/admin/groups/:id': 'admin',
  'GET /api/v1/admin/software/catalog': 'read',
  'POST /api/v1/admin/software/refresh': 'write',
  'GET /api/v1/admin/plugins': 'read',
  'POST /api/v1/admin/plugins/test': 'admin',
  'POST /api/v1/admin/incidents': 'write',
  'POST /api/v1/admin/incidents/:id/updates': 'write',
  'GET /api/v1/admin/incidents/:id': 'read',
  'PUT /api/v1/admin/incidents/:id/postmortem': 'write',
  'DELETE /api/v1/admin/incidents/:id/postmortem': 'write',
  'PATCH /api/v1/admin/incidents/:id': 'write',
  'DELETE /api/v1/admin/incidents/:id': 'admin',
  'GET /api/v1/admin/templates': 'read',
  'POST /api/v1/admin/templates': 'write',
  'PUT /api/v1/admin/templates/:id': 'write',
  'DELETE /api/v1/admin/templates/:id': 'write',
  'POST /api/v1/admin/maintenance': 'write',
  'PUT /api/v1/admin/maintenance/:id': 'write',
  'POST /api/v1/admin/maintenance/:id/updates': 'write',
  'DELETE /api/v1/admin/maintenance/:id': 'write',
  'GET /api/v1/admin/notifiers': 'read',
  'POST /api/v1/admin/notifiers/:id/test': 'admin',
  // Everyone manages their own tokens, but a token cannot make tokens, and only an admin one can revoke
  // another token.
  'GET /api/v1/admin/tokens': 'read',
  'POST /api/v1/admin/tokens': { access: 'read', token: false },
  'DELETE /api/v1/admin/tokens/:id': { access: 'read', token: 'admin' },
  'GET /api/v1/admin/users': 'admin',
  'POST /api/v1/admin/users': 'admin',
  'PATCH /api/v1/admin/users/:id': 'admin',
  'POST /api/v1/admin/users/:id/sign-out': 'admin',
  'DELETE /api/v1/admin/users/:id': 'admin',
  'GET /api/v1/admin/subscribers': 'admin',
  'DELETE /api/v1/admin/subscribers/:id': 'admin',
  'GET /api/v1/admin/audit': 'admin',
};

const RANK: Record<Scope, number> = { read: 1, write: 2, admin: 3 };
const atLeast = (scope: Scope | null, needed: Scope) => scope !== null && RANK[scope] >= RANK[needed];

interface Caller {
  name: string;
  /** What the caller may do; null when the server must not know who it is. */
  scope: Scope | null;
  cookie?: string;
  token?: string;
}

const PASSWORD = 'correct-horse-battery-2';
/** Rate limits would answer 429 long before the matrix is through. */
const CONFIG = `${BASE_CONFIG}rateLimit: { enabled: false }\n`;

/** Anonymous, a session per role, a token per scope and tokens whose owner lost the access they had. */
async function callers(server: Harness): Promise<Caller[]> {
  const admin = await server.login();
  const user = async (role: Role, email = `${role}@test.local`) => {
    const res = await server.request('/api/v1/admin/users', {
      method: 'POST',
      cookie: admin,
      json: { email, name: role, password: PASSWORD, role },
    });
    expect(res.status).toBe(201);
    return { id: (await res.json()).id as string, cookie: await server.login(email, PASSWORD) };
  };
  const token = async (cookie: string, scope: Scope) => {
    const res = await server.request('/api/v1/admin/tokens', {
      method: 'POST',
      cookie,
      json: { name: scope, scopes: [scope] },
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; token: string };
  };
  const viewer = await user('viewer');
  const editor = await user('editor');

  // An admin's token keeps working after the admin is made a viewer, with what a viewer may do.
  const demoted = await user('admin', 'demoted@test.local');
  const demotedToken = await token(demoted.cookie, 'admin');
  const demote = await server.request(`/api/v1/admin/users/${demoted.id}`, {
    method: 'PATCH',
    cookie: admin,
    json: { role: 'viewer' },
  });
  expect(demote.status).toBe(200);
  const expired = await token(admin, 'admin');
  await server.runtime.db.kysely
    .updateTable('api_tokens')
    .set({ expires_at: Date.now() - 1 })
    .where('id', '=', expired.id)
    .execute();
  const gone = await user('admin', 'gone@test.local');
  const goneToken = await token(gone.cookie, 'admin');
  expect(
    (await server.request(`/api/v1/admin/users/${gone.id}`, { method: 'DELETE', cookie: admin })).status,
  ).toBe(204);

  return [
    { name: 'anonymous', scope: null },
    { name: 'viewer', scope: 'read', cookie: viewer.cookie },
    { name: 'editor', scope: 'write', cookie: editor.cookie },
    { name: 'admin', scope: 'admin', cookie: admin },
    { name: 'read token', scope: 'read', token: (await token(admin, 'read')).token },
    { name: 'write token', scope: 'write', token: (await token(admin, 'write')).token },
    { name: 'admin token', scope: 'admin', token: (await token(admin, 'admin')).token },
    { name: 'admin token of a demoted user', scope: 'read', token: demotedToken.token },
    { name: 'expired token', scope: null, token: expired.token },
    { name: 'token of a deleted user', scope: null, token: goneToken.token },
  ];
}

const ruleOf = (entry: Access | Rule): Rule => (typeof entry === 'string' ? { access: entry } : entry);

function expected(rule: Rule, caller: Caller, publicSite: boolean): 'allowed' | 401 | 403 {
  const access =
    rule.access === 'site'
      ? publicSite
        ? 'public'
        : 'read'
      : rule.access === 'versions'
        ? 'read'
        : rule.access;
  if (access === 'public') return 'allowed';
  if (!caller.scope) return 401;
  const needed = caller.token && rule.token !== undefined ? rule.token : access;
  return needed !== false && atLeast(caller.scope, needed) ? 'allowed' : 403;
}

/** What a caller got: 401 or 403 as such, anything else but a server error is `allowed`. */
async function outcome(res: TestResponse): Promise<'allowed' | number> {
  await res.arrayBuffer();
  return res.status === 401 || res.status === 403 || res.status >= 500 ? res.status : 'allowed';
}

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

describe('HTTP routes', () => {
  it('are all listed with who may call them', async () => {
    h = await harness(CONFIG);
    const registered = [...new Set(h.app.routes.map((r) => `${r.method} ${r.path}`))];
    expect(registered.filter((r) => !(r in ROUTES))).toEqual([]);
    expect(Object.keys(ROUTES).filter((r) => !registered.includes(r))).toEqual([]);
  });

  it.each([
    ['a public', true],
    ['a private', false],
  ])('answer each caller on %s site as listed', async (_, publicSite) => {
    h = await harness(publicSite ? CONFIG : CONFIG.replace('timezone: UTC', 'timezone: UTC, public: false'));
    const all = await callers(h);
    const wrong: string[] = [];
    for (const [route, entry] of Object.entries(ROUTES)) {
      if (entry === null) continue;
      const rule = ruleOf(entry);
      const [method, pattern] = route.split(' ') as [string, string];
      // Ids that exist nowhere and empty bodies, so that allowed calls change nothing.
      const path = pattern.replace(/:\w+\{[^}]*\}/g, 'nope.svg').replace(/:\w+/g, 'nope');
      for (const caller of all) {
        const res = await h.request(path, {
          method,
          cookie: caller.cookie,
          token: caller.token,
          json: ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined,
        });
        const want = expected(rule, caller, publicSite);
        const got = await outcome(res);
        if (got !== want) wrong.push(`${route} as ${caller.name}: ${got}, expected ${want}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('are documented in the OpenAPI document with the access they check', async () => {
    h = await harness(CONFIG);
    type Security = Record<string, string[]>[];
    const doc = (await (await h.request('/api/v1/openapi.json')).json()) as {
      paths: Record<string, Record<string, { security?: Security }>>;
    };
    /** What the document says: anonymous callers allowed, and the scope a token needs. */
    const documented = (security: Security = []) => ({
      anonymous: security.some((s) => Object.keys(s).length === 0),
      token: security.find((s) => s.bearerToken)?.bearerToken?.[0] ?? null,
    });
    const wrong: string[] = [];
    let compared = 0;
    for (const [route, entry] of Object.entries(ROUTES)) {
      if (entry === null) continue;
      const [method, pattern] = route.split(' ') as [string, string];
      const path = pattern.replace(/:(\w+)\{[^}]*\}/g, '{$1}.svg').replace(/:(\w+)/g, '{$1}');
      const op = doc.paths[path]?.[method.toLowerCase()];
      if (!op) continue;
      compared++;
      const { access } = ruleOf(entry);
      const got = documented(op.security);
      const want =
        access === 'public'
          ? { anonymous: true, token: got.token }
          : access === 'site' || access === 'versions'
            ? { anonymous: true, token: 'read' }
            : { anonymous: false, token: access };
      if (JSON.stringify(got) !== JSON.stringify(want))
        wrong.push(`${route}: documented ${JSON.stringify(got)}, checks ${JSON.stringify(want)}`);
    }
    expect(compared).toBeGreaterThan(80);
    expect(wrong).toEqual([]);
  });
});

/** The scope each MCP tool needs, from the table in docs/auth.md (mcp.test.ts checks it against the code). */
function documentedScopes(): Record<string, Scope> {
  const doc = readFileSync(fileURLToPath(new URL('../../../docs/auth.md', import.meta.url)), 'utf8');
  return Object.fromEntries(
    doc
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .flatMap((line) => {
        const [, tools = '', scope = ''] = line.split('|');
        return [...tools.matchAll(/`(\w+)`/g)].map((m) => [m[1], scope.trim() as Scope]);
      }),
  );
}

interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  minItems?: number;
  minLength?: number;
  minimum?: number;
}

/** The smallest arguments a tool's input schema accepts, so the call reaches the tool's permission check. */
function sample(s: JsonSchema): unknown {
  if (s.enum) return s.enum[0];
  if (s.anyOf?.[0]) return sample(s.anyOf[0]);
  switch (Array.isArray(s.type) ? s.type[0] : s.type) {
    case 'object':
      return Object.fromEntries((s.required ?? []).map((k) => [k, sample(s.properties?.[k] ?? {})]));
    case 'array':
      return Array.from({ length: s.minItems ?? 0 }, () => sample(s.items ?? {}));
    case 'string':
      return 'x'.repeat(Math.max(1, s.minLength ?? 1));
    case 'number':
    case 'integer':
      return s.minimum ?? 1;
    case 'boolean':
      return false;
    default:
      return null;
  }
}

async function rpc(server: Harness, token: string, method: string, params: unknown = {}) {
  const res = await server.request('/mcp', {
    method: 'POST',
    token,
    headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    json: { jsonrpc: '2.0', id: 1, method, params },
  });
  const text = await res.text();
  const data = text.startsWith('event:')
    ? text
        .split('\n')
        .find((l) => l.startsWith('data: '))
        ?.slice(6)
    : text;
  return { status: res.status, body: data ? JSON.parse(data) : null };
}

describe('MCP tools', () => {
  it('need the scope docs/auth.md lists, also from a token or grant that a role caps', async () => {
    h = await harness(CONFIG);
    const all = (await callers(h)).filter((c) => c.token && c.scope);
    // OAuth grants are capped by the role like tokens are.
    const viewerGrant = await mcpOAuth(h, {
      scope: 'openid status:admin',
      email: 'viewer@test.local',
      password: PASSWORD,
    });
    const adminGrant = await mcpOAuth(h, { scope: 'openid status:write' });
    all.push(
      { name: 'OAuth status:admin of a viewer', scope: 'read', token: viewerGrant.access_token },
      { name: 'OAuth status:write of an admin', scope: 'write', token: adminGrant.access_token },
    );
    const needs = documentedScopes();
    const admin = all.find((c) => c.name === 'admin token')!.token!;
    const tools = (await rpc(h, admin, 'tools/list')).body.result.tools as {
      name: string;
      inputSchema: JsonSchema;
    }[];
    expect(tools.map((t) => t.name).toSorted()).toEqual(Object.keys(needs).toSorted());

    const wrong: string[] = [];
    for (const tool of tools) {
      const needed = needs[tool.name] as Scope;
      for (const caller of all) {
        const res = await rpc(h, caller.token!, 'tools/call', {
          name: tool.name,
          arguments: sample(tool.inputSchema),
        });
        const text: string = res.body?.result?.content?.[0]?.text ?? JSON.stringify(res.body);
        const got = text.startsWith('Permission denied')
          ? 'denied'
          : /input validation/i.test(text)
            ? `invalid arguments (${text})`
            : 'allowed';
        const want = atLeast(caller.scope, needed) ? 'allowed' : 'denied';
        if (res.status !== 200 || got !== want)
          wrong.push(`${tool.name} as ${caller.name}: ${res.status} ${got}, expected ${want}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('turn away callers without a valid credential', async () => {
    h = await harness(CONFIG);
    const none = (await callers(h)).filter((c) => !c.scope);
    for (const caller of none) {
      const res = await h.request('/mcp', {
        method: 'POST',
        token: caller.token,
        headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
        json: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      await res.body?.cancel();
      expect([caller.name, res.status]).toEqual([caller.name, 401]);
    }
  });
});
