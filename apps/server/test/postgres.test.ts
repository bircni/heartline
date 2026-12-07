import { EventEmitter } from 'node:events';
import { PGlite, types } from '@electric-sql/pglite';
import { type Overview, monitorSpecSchema } from '@heartline/shared';
import { Kysely, PGliteDialect, sql } from 'kysely';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pruneOAuthClients, revokeAccess } from '../src/auth/auth.ts';
import { parseConfig } from '../src/config/load.ts';
import type { Db } from '../src/db/index.ts';
import { openDb } from '../src/db/index.ts';
import type { Database } from '../src/db/schema.ts';
import { BASE_CONFIG, type Harness, harness, mcpOAuth, mcpRefresh } from './helpers.ts';

/** BASE_CONFIG with a mail server, so visitors can subscribe. */
const CONFIG = BASE_CONFIG.replace(
  'notifiers:',
  'notifiers:\n  - { id: mail, type: email, from: status@example.com, to: [ops@example.com], smtp: { host: smtp.example.com } }',
);

/** The same scenario against any Postgres: migrations, upserts, bigint timestamps, auth tables. */
async function exercise(db: Db) {
  const h = await harness(CONFIG, { db });
  try {
    const web = h.runtime.monitors.require('web');
    const t = Date.now();
    await h.runtime.engine.record(web, { status: 'up', latencyMs: 120, message: 'ok' }, t);
    await h.runtime.engine.record(web, { status: 'down', latencyMs: null, message: 'HTTP 502' }, t + 1);
    await h.runtime.engine.record(web, { status: 'down', latencyMs: null, message: 'HTTP 502' }, t + 2);
    await h.runtime.engine.refreshPercentiles([new Date(t).toISOString().slice(0, 10)]);
    const o = (await (await h.request('/api/v1/overview?days=3')).json()) as Overview;
    const bar = o.groups[0]?.services[0]?.bars.at(-1);
    expect(o.status).toBe('down');
    expect(bar).toMatchObject({ checks: 3, avgLatencyMs: 120, p95LatencyMs: 120 });
    const detail = await (await h.request('/api/v1/services/web?days=7')).json();
    expect(detail.series).toEqual([expect.objectContaining({ avgLatencyMs: 120, highLatencyMs: 120 })]);
    expect(
      typeof (await db.kysely.selectFrom('check_results').select('checked_at').executeTakeFirstOrThrow())
        .checked_at,
    ).toBe('number');
    const cookie = await h.login();
    const tok = await h.request('/api/v1/admin/tokens', {
      method: 'POST',
      cookie,
      json: { name: 'pg', scopes: ['read'] },
    });
    expect(tok.status).toBe(201);
    // The shared rate limit counter is one upsert; check it on Postgres too.
    const rl = h.runtime.rateLimiter;
    const bucket = { max: 1, window: 60_000 };
    expect(await rl.take(rl.shared, 'pg-test', bucket, t)).toBeNull();
    expect(await rl.take(rl.shared, 'pg-test', bucket, t + 1)).toBeGreaterThan(0);
    expect(await rl.take(rl.shared, 'pg-test', bucket, t + 60_000)).toBeNull();
    // Sign-up is an upsert and a conditional update: two at once both succeed and queue one mail.
    const signUp = (email: string) => h.request('/api/v1/subscribers', { method: 'POST', json: { email } });
    const answers = await Promise.all([signUp('pg@example.com'), signUp('pg@example.com')]);
    expect(answers.map((r) => r.status)).toEqual([202, 202]);
    expect(await db.kysely.selectFrom('subscriber_deliveries').select('kind').execute()).toEqual([
      { kind: 'confirm' },
    ]);
    // Removing a subscriber masks their address in the audit entries written before.
    const subs = h.runtime.subscribers;
    const s = await db.kysely.selectFrom('subscribers').selectAll().executeTakeFirstOrThrow();
    await subs.confirm(subs.token('confirm', s));
    const removed = await h.request(`/api/v1/admin/subscribers/${s.id}`, { method: 'DELETE', cookie });
    expect(removed.status).toBe(204);
    const audit = JSON.stringify(await h.runtime.audit.list());
    expect(audit).toContain('p***@example.com confirmed their subscription');
    expect(audit).not.toContain('pg@example.com');
    // Housekeeping masks what an earlier version kept of a removed subscriber.
    await h.runtime.audit.record(
      { kind: 'subscriber', id: 'old', email: 'old@example.com' },
      {
        action: 'subscriber.unsubscribe',
        entityType: 'subscriber',
        entityId: 'old',
        summary: 'old@example.com unsubscribed',
      },
    );
    await subs.prune();
    expect((await h.runtime.audit.list({ entityId: 'old' }))[0]?.summary).toBe(
      'o***@example.com unsubscribed',
    );
    // Housekeeping forgets sign-ups that were never confirmed.
    expect((await signUp('later@example.com')).status).toBe(202);
    await subs.prune(30, t + 30 * 86_400_000);
    expect(await subs.list()).toEqual([]);
    expect((await h.request('/api/v1/admin/audit', { cookie })).status).toBe(200);
    // A monitor that leaves status.yaml is kept until the purge.
    const withoutApi = parseConfig(BASE_CONFIG.replace(/ {6}- \{ id: api.*\n/, ''), {});
    expect(await h.runtime.monitors.reconcile(withoutApi)).toEqual([{ id: 'api', name: 'API' }]);
    expect(await h.runtime.monitors.reconcile(withoutApi)).toEqual([]);
    expect(await h.runtime.monitors.purgeRemoved(Date.now() + 1)).toBe(1);
    // Postgres refuses negative limits and numbers that are no bigint; the routes must not pass them on.
    for (const path of [
      '/incidents?limit=-1',
      '/incidents?limit=0.5',
      `/incidents?before=${'9'.repeat(20)}:x`,
      '/admin/audit?before=1.5',
      '/admin/audit?before=1e30',
    ])
      expect([path, (await h.request(`/api/v1${path}`, { cookie })).status]).toEqual([path, 200]);
    // Queries on the OAuth provider's tables, whose names and columns are camelCase.
    const mcp = await mcpOAuth(h);
    await h.request('/api/auth/oauth2/register', {
      method: 'POST',
      json: {
        client_name: 'unused',
        redirect_uris: ['http://127.0.0.1:1/cb'],
        token_endpoint_auth_method: 'none',
      },
    });
    expect(await pruneOAuthClients(db, t + 2 * 86_400_000)).toBe(1);
    // Signing a user out everywhere finds those tables and deletes from them.
    expect(
      await revokeAccess(db, (await (await h.request('/api/v1/me', { cookie })).json()).id),
    ).toBeGreaterThan(0);
    expect((await mcpRefresh(h, mcp)).status).toBe(400);
  } finally {
    await h.close();
  }
}

describe('postgres (PGlite)', () => {
  it('runs migrations and the status flow', async () => {
    expect.hasAssertions();
    const pglite = new PGlite({
      parsers: { [types.INT8]: (v: string) => Number(v), [types.NUMERIC]: (v: string) => Number(v) },
    });
    const kysely = new Kysely<Database>({ dialect: new PGliteDialect({ pglite }) });
    await exercise({ kind: 'postgres', kysely, pool: null, close: () => kysely.destroy() });
  }, 60_000);
});

/** A pool with one connection that answers the leader election and can fail like a dropped socket. */
function lockPool(lockQuery: () => Promise<unknown> = async () => ({ rows: [{ locked: true }] })) {
  const client = Object.assign(new EventEmitter(), {
    queries: [] as string[],
    released: [] as unknown[],
    query: (text: string) => {
      client.queries.push(text);
      return text.includes('pg_try_advisory_lock') ? lockQuery() : Promise.resolve({ rows: [] });
    },
    release: (error?: unknown) => void client.released.push(error),
  });
  return { client, pool: { connect: async () => client } as unknown as pg.Pool };
}

describe('postgres connection loss', () => {
  let h: Harness | null = null;
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  it('keeps the process alive when idle or busy connections drop', async () => {
    const db = openDb('postgres://heartline@127.0.0.1:1/heartline');
    const pool = db.pool as pg.Pool;
    const conn = new EventEmitter();
    pool.emit('connect', conn);
    const dropped = new Error('Connection terminated unexpectedly');
    expect(() => conn.emit('error', dropped)).not.toThrow();
    expect(() => pool.emit('error', dropped)).not.toThrow();
    await db.close();
  });

  it('gives up leadership when the lock connection drops, and frees the connection', async () => {
    const { client, pool } = lockPool();
    h = await harness(undefined, { db: { ...openDb('sqlite::memory:'), pool } });
    await h.runtime.scheduler.start();
    expect(h.runtime.scheduler.isLeader).toBe(true);
    client.emit('error', new Error('Connection terminated unexpectedly'));
    expect(h.runtime.scheduler.isLeader).toBe(false);
    expect(client.released).toEqual([true]);
  });

  it('shuts down cleanly when the lock connection drops while it unlocks', async () => {
    const { client, pool } = lockPool();
    h = await harness(undefined, { db: { ...openDb('sqlite::memory:'), pool } });
    await h.runtime.scheduler.start();
    // Like pg: 'error' comes before the running query rejects.
    client.query = () => {
      const dropped = new Error('Connection terminated unexpectedly');
      client.emit('error', dropped);
      return Promise.reject(dropped);
    };
    await expect(h.runtime.scheduler.stop()).resolves.toBeUndefined();
    expect(client.released).toEqual([true]);
  });

  it('has Postgres probe the session that holds the lock', async () => {
    const { client, pool } = lockPool();
    h = await harness(undefined, { db: { ...openDb('sqlite::memory:'), pool } });
    await h.runtime.scheduler.start();
    expect(client.queries.join('\n')).toMatch(/tcp_keepalives_idle = 30\b/);
    expect(client.queries.join('\n')).toMatch(/tcp_user_timeout = 60000\b/);
  });

  it('frees the connection when the election query fails', async () => {
    const { client, pool } = lockPool(() => Promise.reject(new Error('Connection terminated unexpectedly')));
    h = await harness(undefined, { db: { ...openDb('sqlite::memory:'), pool } });
    await h.runtime.scheduler.start();
    expect(h.runtime.scheduler.isLeader).toBe(false);
    expect(client.released).toEqual([true]);
  });
});

const docker = await import('testcontainers')
  .then((m) => m.getContainerRuntimeClient())
  .then(
    () => true,
    () => false,
  );

// CI runners have Docker; there a missing container runtime fails the run instead of skipping these.
describe.skipIf(!docker && !process.env.CI)('postgres (container)', () => {
  it('works against real Postgres and elects exactly one scheduler leader', async () => {
    expect.hasAssertions();
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
    const container = await new PostgreSqlContainer('postgres:18-alpine').start();
    try {
      await exercise(openDb(container.getConnectionUri()));
      const a = await harness(undefined, { db: openDb(container.getConnectionUri()) });
      const b = await harness(undefined, { db: openDb(container.getConnectionUri()) });
      const other = openDb(container.getConnectionUri());
      const sessions: pg.PoolClient[] = [];
      for (const h of [a, b]) h.runtime.db.pool?.on('acquire', (c: pg.PoolClient) => sessions.push(c));
      try {
        await a.runtime.scheduler.start();
        await b.runtime.scheduler.start();
        expect([a.runtime.scheduler.isLeader, b.runtime.scheduler.isLeader].filter(Boolean)).toHaveLength(1);
        const [leader, follower] = a.runtime.scheduler.isLeader ? [a, b] : [b, a];

        // Postgres probes the lock session, so the lock of a leader whose host vanished frees up quickly.
        const { rows } = await sql<{ pid: number }>`select pid from pg_locks
          where locktype = 'advisory' and objid = 7271337 and granted`.execute(other.kysely);
        const lock = sessions.find((c) => (c as unknown as { processID: number }).processID === rows[0]?.pid);
        expect((await lock?.query('show tcp_keepalives_idle'))?.rows).toEqual([
          { tcp_keepalives_idle: '30' },
        ]);
        expect((await lock?.query('show tcp_user_timeout'))?.rows).toEqual([{ tcp_user_timeout: '60000' }]);

        // Failures that two replicas record at once count up one after another and alert once, also the
        // first ones of a new service, which has no state yet to lock (e.g. an alert group that fires twice).
        const spec = monitorSpecSchema.parse({
          id: 'alerts',
          name: 'Alerts',
          type: 'push',
          heartbeat: false,
          notify: ['teams'],
          autoIncident: true,
        });
        await a.runtime.monitors.create(spec, 'web');
        await b.runtime.monitors.reload();
        a.sent.length = 0;
        b.sent.length = 0;
        const t = Date.now();
        const down = { status: 'down', latencyMs: null, message: 'firing' } as const;
        await Promise.all(
          [a, b, a, b].map((h, i) =>
            h.runtime.engine.record(h.runtime.monitors.require('alerts'), down, t + i),
          ),
        );
        const state = await other.kysely
          .selectFrom('monitor_state')
          .select(['status', 'consecutive_failures'])
          .where('monitor_id', '=', 'alerts')
          .executeTakeFirst();
        expect(state).toEqual({ status: 'down', consecutive_failures: 4 });
        expect(a.sent.length + b.sent.length).toBe(1);
        const open = await a.runtime.incidents.list({ activeOnly: true, monitorId: 'alerts' });
        expect(open.map((i) => i.automatic)).toEqual([true]);

        // A database restart ends every connection: the leader gives up its lock, nobody crashes.
        await sql`select pg_terminate_backend(pid) from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()`.execute(other.kysely);
        await vi.waitFor(() => expect(leader.runtime.scheduler.isLeader).toBe(false));
        // Requests that hit a dead connection fail; the pool then opens new ones.
        await vi.waitFor(async () => expect((await follower.request('/api/v1/overview')).status).toBe(200));
        // The next election, here started by hand, moves the checks to the other replica.
        await follower.runtime.scheduler.stop();
        await follower.runtime.scheduler.start();
        expect(follower.runtime.scheduler.isLeader).toBe(true);
        // A replica that shuts down hands the lock over at once.
        await follower.runtime.scheduler.stop();
        await leader.runtime.scheduler.stop();
        await leader.runtime.scheduler.start();
        expect(leader.runtime.scheduler.isLeader).toBe(true);
      } finally {
        await a.close();
        await b.close();
        await other.close();
      }
    } finally {
      await container.stop();
    }
  }, 180_000);
});
