import { isIP } from 'node:net';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';
import { sql } from 'kysely';
import type { Vars } from '../auth/principal.ts';
import type { AppContext } from '../context.ts';
import type { Db } from '../db/index.ts';
import { log } from '../util/log.ts';

export interface Bucket {
  max: number;
  /** Window length in ms. */
  window: number;
}

/** IPv4 clients of a dual-stack socket or proxy show up as `::ffff:a.b.c.d`. */
const unmapped = (ip: string) => (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip) ? ip.slice(7) : ip);

/** An address from a header; some proxies add the port, as `a.b.c.d:port` or `[v6]:port`. */
const address = (value: string | undefined): string | null => {
  const entry = value?.trim() ?? '';
  const ip = /^\[(.+)\](?::\d+)?$/.exec(entry)?.[1] ?? /^([\d.]+):\d+$/.exec(entry)?.[1] ?? entry;
  return isIP(ip) ? unmapped(ip) : null;
};

/**
 * What a client is limited by: its IPv4 address, or its IPv6 /64 network, since a host usually has a whole /64
 * to pick addresses from. Like NAT on IPv4, that can put several devices of one network in one bucket.
 */
export function rateKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.split('%')[0]!.split('::');
  // An IPv4 address at the end stands for the last two groups.
  const groups = (part = '') =>
    (part ? part.split(':') : []).flatMap((g) => (g.includes('.') ? ['0', '0'] : [g]));
  const left = groups(head);
  const right = groups(tail);
  const all =
    tail === undefined
      ? left
      : [...left, ...Array.from({ length: 8 - left.length - right.length }, () => '0'), ...right];
  return `${all
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}

/**
 * The client's IP. Behind reverse proxies every request comes from the nearest one, and each L7 proxy appends
 * the address it sees to X-Forwarded-For. With `trustProxy` set to the number of proxies that append (`true`
 * for one), the entry that many places from the right is the client; anything further left is whatever the
 * client sent.
 */
export function clientIp(c: Context, trustProxy: boolean | number): string {
  const hops = typeof trustProxy === 'number' ? trustProxy : trustProxy ? 1 : 0;
  if (hops > 0) {
    const chain = c.req.header('x-forwarded-for')?.split(',');
    // Fewer entries than proxies: the request came in past the outer ones, so the first entry is the client.
    // X-Real-IP is for proxies that set only that; next to X-Forwarded-For it may be the client's own.
    const ip = chain ? address(chain.at(-hops) ?? chain[0]) : address(c.req.header('x-real-ip'));
    if (ip) return ip;
  }
  try {
    const remote = getConnInfo(c).remote.address;
    return remote ? unmapped(remote) : 'unknown';
  } catch {
    // In-process requests (tests) have no socket.
    return 'unknown';
  }
}

/** Fixed-window counters. */
export interface RateStore {
  /** Counts one hit and returns the count in the current window. */
  hit(key: string, windowStart: number): Promise<number>;
  prune(before: number): Promise<void>;
}

/** Per-process counters: cheap, but each replica counts on its own. */
export class MemoryRateStore implements RateStore {
  readonly #hits = new Map<string, { start: number; count: number }>();
  #window = 0;

  get size(): number {
    return this.#hits.size;
  }

  async hit(key: string, windowStart: number): Promise<number> {
    // Housekeeping runs on the leader only, so every replica forgets finished windows when a new one starts.
    // That assumes one window length for every bucket kept here; today that is the `public` one.
    if (windowStart > this.#window) {
      this.#window = windowStart;
      await this.prune(windowStart);
    }
    const cur = this.#hits.get(key);
    const next =
      cur && cur.start === windowStart
        ? { start: windowStart, count: cur.count + 1 }
        : { start: windowStart, count: 1 };
    this.#hits.set(key, next);
    return next.count;
  }

  async prune(before: number): Promise<void> {
    for (const [k, v] of this.#hits) if (v.start < before) this.#hits.delete(k);
  }
}

/** Counters in the database, so every replica shares them. One atomic statement per hit. */
export class DbRateStore implements RateStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async hit(key: string, windowStart: number): Promise<number> {
    const row = await this.#db.kysely
      .insertInto('rate_limits')
      .values({ key, window_start: windowStart, count: 1 })
      .onConflict((oc) =>
        oc.column('key').doUpdateSet({
          count: sql<number>`case when rate_limits.window_start = excluded.window_start then rate_limits.count + 1 else 1 end`,
          window_start: sql<number>`excluded.window_start`,
        }),
      )
      .returning('count')
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async prune(before: number): Promise<void> {
    await this.#db.kysely.deleteFrom('rate_limits').where('window_start', '<', before).execute();
  }
}

export class RateLimiter {
  readonly memory = new MemoryRateStore();
  readonly shared: RateStore;

  constructor(db: Db) {
    this.shared = new DbRateStore(db);
  }

  /** Counts a hit; returns the seconds to wait when the bucket is exhausted, else null. */
  async take(store: RateStore, key: string, bucket: Bucket, now = Date.now()): Promise<number | null> {
    const start = Math.floor(now / bucket.window) * bucket.window;
    const count = await store.hit(key, start);
    return count > bucket.max ? Math.max(1, Math.ceil((start + bucket.window - now) / 1000)) : null;
  }

  /** Drops counters of windows that ended before `now - maxWindow`. */
  async prune(maxWindowMs: number, now = Date.now()): Promise<void> {
    await this.memory.prune(now - maxWindowMs);
    await this.shared.prune(now - maxWindowMs);
  }
}

function tooMany(c: Context, retryAfter: number): Response {
  c.header('retry-after', String(retryAfter));
  return c.json({ error: 'Too many requests. Try again in a moment.' }, 429);
}

/**
 * Limits a bucket per client IP. `shared` buckets are counted in the database (security limits that must hold
 * across replicas); others per process (load shedding).
 */
export function rateLimit(
  app: AppContext,
  name: 'public' | 'auth' | (string & {}),
  opts: { shared: boolean; bucket?: () => Bucket; skip?: (c: Context<Vars>) => boolean },
): MiddlewareHandler<Vars> {
  return async (c, next) => {
    const cfg = app.config().rateLimit;
    if (!cfg.enabled || opts.skip?.(c)) return next();
    const bucket = opts.bucket?.() ?? (name === 'auth' ? cfg.auth : cfg.public);
    const key = `${name}:${rateKey(clientIp(c, cfg.trustProxy))}`;
    let wait: number | null = null;
    try {
      wait = await app.rateLimiter.take(
        opts.shared ? app.rateLimiter.shared : app.rateLimiter.memory,
        key,
        bucket,
      );
    } catch (error) {
      // A database hiccup must not lock everyone out.
      log.warn('rate limit check failed; allowing the request', { bucket: name, error });
    }
    if (wait !== null) return tooMany(c, wait);
    return next();
  };
}
