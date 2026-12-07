import { resolve } from 'node:path';
import { ConfigError } from './config/load.ts';

export interface Env {
  port: number;
  host: string;
  databaseUrl: string;
  configPath: string;
  pluginsDir: string;
  webDist: string | null;
  baseUrl: string;
  /** How this process reaches itself (JWKS for MCP token checks), independent of ingress/DNS. */
  internalUrl: string;
  authSecret: string;
  isProduction: boolean;
  /** NVD API key for vulnerability lookups (optional, raises the rate limit). */
  nvdApiKey: string | null;
  /** HEARTLINE_OFFLINE=1: never contact vulnerability or release data sources. */
  offline: boolean;
  /** GitHub token for release lookups (optional, raises the API rate limit). */
  githubToken: string | null;
  /** MCP_ENABLED=false turns the MCP endpoint and its OAuth provider off. */
  mcpEnabled: boolean;
}

/** Used without AUTH_SECRET, and only for development on a loopback BASE_URL; it is public. */
export const DEV_SECRET = 'dev-only-insecure-secret-change-me-0123456789';

export const isLoopbackHost = (hostname: string) =>
  hostname === 'localhost' || hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);

/** Development on this machine: not production, and BASE_URL on loopback. */
export function isLocalDev(env: Pick<Env, 'isProduction' | 'baseUrl'>): boolean {
  return !env.isProduction && isLoopbackHost(new URL(env.baseUrl).hostname);
}

/** The Vite dev server, trusted for sign-in during local development only. */
export function devOrigins(env: Pick<Env, 'isProduction' | 'baseUrl'>): string[] {
  return isLocalDev(env) ? ['http://localhost:5173'] : [];
}

/**
 * AUTH_SECRET signs sessions and subscriber links and encrypts the signing keys, so a missing or published one
 * is refused outside local development. Runs with the final BASE_URL (status.yaml's `site.baseUrl` wins).
 */
export function checkSecret(env: Env): void {
  if (isLocalDev(env)) return;
  const fix =
    'set AUTH_SECRET to 32 or more random characters (`openssl rand -hex 24`); changing it signs everyone out';
  if (env.authSecret === DEV_SECRET)
    throw new ConfigError(
      `AUTH_SECRET must be set unless BASE_URL is a loopback address in development: ${fix}`,
    );
  if (env.authSecret.includes('change-me'))
    throw new ConfigError(`AUTH_SECRET is still an example value: ${fix}`);
}

/** The path part of the public URL, e.g. `/heartline` for `https://example.com/heartline`; `''` at the root. */
export function basePathOf(baseUrl: string): string {
  return new URL(baseUrl).pathname.replace(/\/+$/, '');
}

/** A switch such as MCP_ENABLED; unset or empty keeps the default. */
function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (['1', 'true', 'yes', 'on', 'enabled'].includes(value)) return true;
  if (['0', 'false', 'no', 'off', 'disabled'].includes(value)) return false;
  throw new ConfigError(`${name} must be true or false, not "${env[name]}"`);
}

export function readEnv(env: NodeJS.ProcessEnv = process.env): Env {
  const isProduction = env.NODE_ENV === 'production';
  const port = env.PORT?.trim() ? Number(env.PORT) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new ConfigError(`PORT must be a port number from 1 to 65535, not "${env.PORT}"`);
  const baseUrl = env.BASE_URL?.trim() || `http://localhost:${port}`;
  if (!['http:', 'https:'].includes(URL.parse(baseUrl)?.protocol ?? ''))
    throw new ConfigError(
      `BASE_URL must be an http(s) URL such as https://status.example.com, not "${baseUrl}"`,
    );
  const secret = env.AUTH_SECRET || env.BETTER_AUTH_SECRET;
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: env.DATABASE_URL ?? 'sqlite:./data/status.db',
    configPath: resolve(env.CONFIG_PATH ?? 'status.yaml'),
    pluginsDir: resolve(env.PLUGINS_DIR ?? 'plugins'),
    webDist: env.WEB_DIST === '' ? null : resolve(env.WEB_DIST ?? '../web/dist'),
    baseUrl: baseUrl.replace(/\/$/, ''),
    internalUrl: `http://127.0.0.1:${port}`,
    authSecret: secret || DEV_SECRET,
    isProduction,
    nvdApiKey: env.NVD_API_KEY?.trim() || null,
    offline: flag(env, 'HEARTLINE_OFFLINE', false),
    githubToken: env.GITHUB_TOKEN?.trim() || null,
    mcpEnabled: flag(env, 'MCP_ENABLED', true),
  };
}
