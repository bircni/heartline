import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getPath } from 'hono/utils/url';
import { adminRoutes } from './api/admin.ts';
import { embedCors, securityHeaders } from './api/cors.ts';
import { onError } from './api/errors.ts';
import { rateLimit } from './api/rate-limit.ts';
import { docsHtml, openApiDocument } from './api/openapi.ts';
import { bootstrapRoutes, publicRoutes } from './api/public.ts';
import { pushRoutes } from './api/push.ts';
import { v2Routes } from './api/v2.ts';
import { subscribeRoutes, subscriberLinkRoutes } from './api/subscribers.ts';
import { mcpAvailable } from './auth/auth.ts';
import { type Vars, principalMiddleware, sameOriginWrites } from './auth/principal.ts';
import type { AppContext } from './context.ts';
import { basePathOf } from './env.ts';
import { mcpHandler } from './mcp/server.ts';
import { pageMeta, renderIndex } from './web/meta.ts';

/** better-auth endpoints that take a password or create a client: sign-in and client registration. */
const AUTH_LIMITED = /^\/api\/auth\/(sign-in|oauth2\/register)(\/|$)/;

/**
 * The better-auth routes in use: sign-in and out, the session, OAuth logins and the OAuth provider for MCP
 * with its discovery documents. better-auth mounts many more (profile and password changes, account
 * linking, OAuth client management, the IdP's tokens) that nothing here needs; they answer 404, also the
 * ones a better-auth upgrade adds.
 */
export const AUTH_ROUTES = [
  'get-session',
  'sign-in/email',
  'sign-in/social',
  'sign-out',
  'callback/:id',
  'error',
  'jwks',
  'oauth2/authorize',
  'oauth2/consent',
  'oauth2/continue',
  'oauth2/token',
  'oauth2/register',
  'oauth2/public-client',
  'oauth2/userinfo',
  'oauth2/revoke',
  'oauth2/introspect',
  'oauth2/end-session',
  'oauth2/end-session/confirm',
  '.well-known/openid-configuration',
  '.well-known/oauth-authorization-server',
];
const AUTH_ROUTE = new RegExp(
  `^/api/auth/(${AUTH_ROUTES.map((r) => r.replaceAll('.', '\\.').replaceAll(':id', '[^/]+')).join('|')})$`,
);
/** The JSON object in `text`, or an empty one. */
const objectOf = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/**
 * OAuth requests that name their client by URL, in the query or body, in Basic credentials or in a client
 * assertion: the server fetches and stores that client's metadata document.
 */
async function fetchesClient(c: Context<Vars>): Promise<boolean> {
  if (!c.req.path.startsWith('/api/auth/oauth2/')) return false;
  const ids: unknown[] = [c.req.query('client_id')];
  const basic = /^basic +(\S+)/i.exec(c.req.header('authorization') ?? '')?.[1];
  if (basic) ids.push(Buffer.from(basic, 'base64').toString().split(':')[0]);
  if (c.req.method === 'POST') {
    // A copy: better-auth reads the body itself.
    const text = await c.req.raw.clone().text();
    const body = c.req.header('content-type')?.includes('json')
      ? objectOf(text)
      : Object.fromEntries(new URLSearchParams(text));
    const assertion = typeof body.client_assertion === 'string' ? body.client_assertion.split('.')[1] : '';
    const claims = objectOf(Buffer.from(assertion ?? '', 'base64url').toString());
    ids.push(body.client_id, claims.iss, claims.sub);
  }
  // Basic credentials carry the id form-encoded.
  return ids.some((id) => typeof id === 'string' && /^https?(:\/\/|%3a%2f%2f)/i.test(id));
}

/** The largest request body read; the biggest legitimate ones (postmortems, 50,000 characters) stay far below. */
const MAX_BODY = 1024 * 1024;

/** A request path without BASE_URL's sub-path; proxies differ in whether they strip it, so both work. */
export function stripBasePath(path: string, prefix: string): string {
  if (!prefix || path === prefix) return prefix ? '/' : path;
  return path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : path;
}

export function createApp(app: AppContext) {
  const prefix = basePathOf(app.env.baseUrl);
  // Routes below match the path without the sub-path; c.req.raw keeps the URL as it came in.
  const h = new Hono<Vars>(prefix ? { getPath: (req) => stripBasePath(getPath(req), prefix) } : {});
  /** better-auth matches its routes on the full path, so a stripped sub-path is put back. */
  const authRequest = (req: Request) => {
    if (!prefix) return req;
    const url = new URL(req.url);
    if (url.pathname.startsWith(`${prefix}/`)) return req;
    url.pathname = `${prefix}${url.pathname}`;
    return new Request(url, req);
  };
  h.onError(onError);
  h.use('*', securityHeaders(app));
  h.use('*', embedCors(app));
  // Ahead of sign-in, MCP and every route that reads a body: nobody can make the server buffer more than this.
  h.use(
    '*',
    bodyLimit({
      maxSize: MAX_BODY,
      onError: (c) => c.json({ error: 'request body is too large; the limit is 1 MB' }, 413),
    }),
  );

  h.get('/healthz', (c) => c.json({ ok: true }));
  h.get('/readyz', async (c) => {
    try {
      await app.db.kysely.selectFrom('monitors').select('id').limit(1).execute();
      return c.json({ ok: true, leader: app.scheduler.isLeader });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  // Sign-in and OAuth clients registering or fetched: a shared limit per IP against password guessing and spam.
  const authLimit = rateLimit(app, 'auth', { shared: true });
  h.use('/api/auth/*', async (c, next) => {
    if (!AUTH_ROUTE.test(c.req.path)) return c.json({ error: 'not found' }, 404);
    const limited = (c.req.method === 'POST' && AUTH_LIMITED.test(c.req.path)) || (await fetchesClient(c));
    return limited ? authLimit(c, next) : next();
  });
  // better-auth: sessions, OAuth logins, the OAuth 2.1 provider for MCP and its discovery documents.
  h.on(['GET', 'POST'], '/api/auth/*', (c) => app.auth.handler(authRequest(c.req.raw)));
  // OAuth discovery documents sit at the host root (RFC 8414, RFC 9728), also under a sub-path.
  h.on(['GET', 'HEAD'], '/.well-known/*', (c) => app.auth.handler(c.req.raw));

  if (mcpAvailable(app.env)) {
    const mcp = mcpHandler(app);
    h.on(['GET', 'POST', 'DELETE'], '/mcp', (c) => mcp(c.req.raw));
  } else {
    h.all('/mcp', (c) => c.json({ error: 'MCP is not enabled on this server' }, 404));
  }

  let openapi: Record<string, unknown> | null = null;
  const doc = () => (openapi ??= openApiDocument(app.env.baseUrl));
  h.get('/api/v1/openapi.json', (c) => c.json(doc()));
  h.get('/api/docs', (c) => c.html(docsHtml(doc())));

  h.use('/api/v1/*', principalMiddleware(app));
  h.use('/api/v1/*', sameOriginWrites(app));
  // Anonymous reads are limited per replica; signed-in users and API tokens are not.
  h.use(
    '/api/v1/*',
    rateLimit(app, 'public', {
      shared: false,
      // Pushes have their own limit.
      skip: (c) => c.get('principal') !== null || c.req.path.startsWith('/api/v1/push/'),
    }),
  );
  // Before the public routes: the push secret is the credential, also on private sites.
  h.route('/api/v1', pushRoutes(app));
  h.route('/api/v1', subscriberLinkRoutes(app));
  h.route('/api/v1', bootstrapRoutes(app));
  h.route('/api/v1/admin', adminRoutes(app));
  h.route('/api/v1', subscribeRoutes(app));
  h.route('/api/v1', publicRoutes(app));
  // Status API v2: the common status page JSON format.
  h.use('/api/v2/*', principalMiddleware(app));
  h.use('/api/v2/*', rateLimit(app, 'public', { shared: false, skip: (c) => c.get('principal') !== null }));
  h.route('/api/v2', v2Routes(app));
  h.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

  const dist = app.env.webDist;
  if (dist && existsSync(join(dist, 'index.html'))) {
    const root = relative(process.cwd(), dist) || '.';
    h.use('/widget.js', async (c, next) => {
      await next();
      // A stable name other sites load: keep it fresh enough to pick up new versions.
      c.header('cache-control', 'public, max-age=300');
    });
    h.use('/assets/*', async (c, next) => {
      c.header('cache-control', 'public, max-age=31536000, immutable');
      await next();
    });
    // index.html gets the page's title and meta tags; rendered pages are kept for 30 s per path.
    let indexHtml: string | null = null;
    const rendered = new Map<string, { at: number; html: string }>();
    const page = async (c: Context) => {
      indexHtml ??= await readFile(join(dist, 'index.html'), 'utf8');
      const path = c.req.path === '/index.html' ? '/' : c.req.path;
      const now = Date.now();
      let hit = rendered.get(path);
      if (!hit || now - hit.at > 30_000) {
        const site = app.site();
        const html = renderIndex(indexHtml, await pageMeta(app, path), {
          url: `${app.env.baseUrl}${path === '/' ? '' : path}`,
          siteName: site.title,
          favicon: site.faviconUrl,
          image: app.config().site.ogImage ?? null,
          basePath: prefix,
        });
        if (rendered.size > 500) rendered.clear();
        hit = { at: now, html };
        rendered.set(path, hit);
      }
      c.header('cache-control', 'no-cache');
      return c.html(hit.html);
    };
    // Before the static files, which would serve the raw index.html for `/`.
    h.get('/', page);
    h.get('/index.html', page);
    h.use('*', serveStatic({ root }));
    h.get('*', page);
  } else {
    h.get('/', (c) =>
      c.text('heartline API is running. Build apps/web (pnpm build) to serve the UI from here.'),
    );
  }
  return h;
}
