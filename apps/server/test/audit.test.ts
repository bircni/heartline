import type { AuditEntryDto } from '@heartline/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRateStore, RateLimiter, rateKey } from '../src/api/rate-limit.ts';
import { openDb } from '../src/db/index.ts';
import { migrate } from '../src/db/migrations.ts';
import { redact } from '../src/services/audit.ts';
import { BASE_CONFIG, type Harness, harness } from './helpers.ts';

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const audit = async (cookie: string, query = ''): Promise<AuditEntryDto[]> =>
  (await h!.request(`/api/v1/admin/audit${query}`, { cookie })).json();

/** A failed sign-in that came through proxies, which set X-Forwarded-For. */
const attempt = (forwardedFor: string, headers: Record<string, string> = {}) =>
  h!.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'x-forwarded-for': forwardedFor, ...headers },
    json: { email: 'admin@test.local', password: 'wrong-password-123' },
  });

describe('audit log', () => {
  it('records who changed what, without secrets', async () => {
    h = await harness();
    const cookie = await h.login();
    const created = await h.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: {
        group: 'X',
        spec: {
          id: 'secret-http',
          name: 'Secret',
          type: 'http',
          url: 'http://127.0.0.1:1/',
          headers: { Authorization: 'Bearer hunter2' },
        },
      },
    });
    expect(created.status).toBe(201);
    await h.request('/api/v1/admin/monitors/secret-http/pause', {
      method: 'POST',
      cookie,
      json: { paused: true },
    });
    const incident = await (
      await h.request('/api/v1/admin/incidents', {
        method: 'POST',
        cookie,
        json: { title: 'Slow', message: 'Looking', services: ['web'], notify: false },
      })
    ).json();
    await h.request(`/api/v1/admin/incidents/${incident.id}`, { method: 'DELETE', cookie });
    const token = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie,
        json: { name: 'ci', scopes: ['read'] },
      })
    ).json();
    await h.request(`/api/v1/admin/monitors/secret-http`, { method: 'DELETE', cookie });

    const entries = await audit(cookie);
    expect(entries.map((e) => e.action)).toEqual([
      'monitor.delete',
      'token.create',
      'incident.delete',
      'incident.create',
      'monitor.pause',
      'monitor.create',
      // The monitor named a group that did not exist yet.
      'group.create',
    ]);
    expect(entries.every((e) => e.actor.name === 'Admin' && e.actor.via === 'session')).toBe(true);
    const all = JSON.stringify(entries);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain(token.token);
    expect(entries.find((e) => e.action === 'incident.delete')?.summary).toBe('Deleted incident “Slow”');

    const monitorsOnly = await audit(cookie, '?entityType=monitor&entityId=secret-http');
    expect(monitorsOnly).toHaveLength(3);
    const older = await audit(cookie, `?before=${entries[2]!.at}&limit=1`);
    expect(older).toHaveLength(1);
    expect(older[0]!.at).toBeLessThan(entries[2]!.at);
  });

  it('records automatic incidents as system actions and is admin-only', async () => {
    h = await harness();
    const web = h.runtime.monitors.require('web');
    const t = Date.now();
    await h.runtime.engine.record(web, { status: 'down', latencyMs: null, message: 'HTTP 502' }, t);
    await h.runtime.engine.record(web, { status: 'down', latencyMs: null, message: 'HTTP 502' }, t + 1);
    await h.runtime.engine.record(web, { status: 'up', latencyMs: 10, message: 'ok' }, t + 2);
    const cookie = await h.login();
    const entries = await audit(cookie);
    expect(entries.map((e) => [e.action, e.actor.via])).toEqual([
      ['incident.auto_resolve', 'system'],
      ['incident.auto_open', 'system'],
    ]);

    const { token } = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie,
        json: { name: 'r', scopes: ['read'] },
      })
    ).json();
    expect((await h.request('/api/v1/admin/audit', { token })).status).toBe(403);
  });

  it('lists entries from the same millisecond newest first', async () => {
    h = await harness();
    const now = Date.now();
    const actions = Array.from({ length: 30 }, (_, i) => `a.n${i}`);
    for (const action of actions)
      await h.runtime.audit.record({ kind: 'system' }, { action, entityType: 'x', summary: action }, now);
    const listed = (await h.runtime.audit.list()).map((e) => e.action);
    expect(listed).toEqual(actions.toReversed());
  });

  it('prunes entries older than the retention', async () => {
    h = await harness();
    const now = Date.now();
    await h.runtime.audit.record(
      { kind: 'system' },
      { action: 'a.old', entityType: 'x', summary: 'old' },
      now - 400 * 86_400_000,
    );
    await h.runtime.audit.record(
      { kind: 'system' },
      { action: 'a.new', entityType: 'x', summary: 'new' },
      now,
    );
    expect(await h.runtime.audit.prune(365, now)).toBe(1);
    expect((await h.runtime.audit.list()).map((e) => e.action)).toEqual(['a.new']);
  });

  it('redacts credential-looking keys at any depth', () => {
    expect(
      redact({
        a: 1,
        password: 'x',
        nested: [{ apiKey: 'k', clientSecret: 's', token: '' }],
        headers: { Cookie: 'c' },
      }),
    ).toEqual({
      a: 1,
      password: '[redacted]',
      nested: [{ apiKey: '[redacted]', clientSecret: '[redacted]', token: '' }],
      headers: { Cookie: '[redacted]' },
    });
  });
});

describe('rate limiting', () => {
  const limited = (yaml: string) => BASE_CONFIG + `rateLimit:\n  ${yaml}\n`;
  // Windows are fixed; a run that crossed into the next minute would start counting again.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 0, 1));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('limits anonymous reads but not signed-in users', async () => {
    h = await harness(limited('public: { max: 3, window: 1m }'));
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await h.request('/api/v1/overview')).status);
    expect(codes).toEqual([200, 200, 200, 429]);
    const blocked = await h.request('/api/v1/overview');
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await blocked.json()).error).toMatch(/Too many requests/);
    const cookie = await h.login();
    expect((await h.request('/api/v1/overview', { cookie })).status).toBe(200);
  });

  it('limits sign-in attempts per client IP', async () => {
    h = await harness(limited('auth: { max: 2, window: 1m }\n  trustProxy: true'));
    expect((await attempt('10.0.0.1')).status).toBe(401);
    expect((await attempt('10.0.0.1')).status).toBe(401);
    expect((await attempt('10.0.0.1')).status).toBe(429);
    // The proxy appends the address it sees; what the client sent in front of it is not used.
    expect((await attempt('203.0.113.9, 10.0.0.1')).status).toBe(429);
    // Another client is not affected.
    expect((await attempt('10.0.0.2')).status).toBe(401);
  });

  it('takes the client IP as many hops back as there are proxies, and only real addresses', async () => {
    h = await harness(limited('auth: { max: 1, window: 1m }\n  trustProxy: 2'));
    const cookie = await h.login();
    const audited = async (headers: Record<string, string>) => {
      await h!.request('/api/v1/admin/monitors/web/pause', {
        method: 'POST',
        cookie,
        headers,
        json: { paused: true },
      });
      return (await audit(cookie))[0]!.ip;
    };
    expect(await audited({ 'x-forwarded-for': '192.0.2.66, 198.51.100.8, 10.0.0.1' })).toBe('198.51.100.8');
    // Some proxies add the port.
    expect(await audited({ 'x-forwarded-for': '192.0.2.66, [2001:db8::8]:4711, 10.0.0.1' })).toBe(
      '2001:db8::8',
    );
    // A proxy that sets only X-Real-IP.
    expect(await audited({ 'x-real-ip': '198.51.100.20' })).toBe('198.51.100.20');

    // A CDN in front of the ingress: the client is second from the right.
    expect((await attempt('203.0.113.9, 198.51.100.7, 10.0.0.1')).status).toBe(401);
    expect((await attempt('192.0.2.1, 198.51.100.7, 10.0.0.2')).status).toBe(429);
    // An entry with a port; X-Real-IP next to X-Forwarded-For may be the client's own and is not read.
    expect(
      (await attempt('192.0.2.1, 198.51.100.7:4711, 10.0.0.2', { 'x-real-ip': '192.0.2.7' })).status,
    ).toBe(429);
    // Anything but an address falls back to the connection's (none for in-process requests, like the login).
    await attempt(`${'x'.repeat(2000)}, 10.0.0.1`, { 'x-real-ip': '192.0.2.8' });
    const keys = await h.runtime.db.kysely.selectFrom('rate_limits').select('key').orderBy('key').execute();
    expect(keys.map((k) => k.key)).toEqual(['auth:198.51.100.7', 'auth:unknown']);
  });

  it('limits IPv6 clients per /64 network, and IPv4 ones on a dual-stack socket as IPv4', async () => {
    h = await harness(limited('auth: { max: 2, window: 1m }\n  trustProxy: true'));
    expect((await attempt('2001:db8:1:2::1')).status).toBe(401);
    expect((await attempt('2001:db8:1:2:ffff::9')).status).toBe(401);
    expect((await attempt('2001:0db8:0001:0002:0000:0000:0000:0042')).status).toBe(429);
    expect((await attempt('2001:db8:1:3::1')).status).toBe(401);
    expect((await attempt('::ffff:192.0.2.1')).status).toBe(401);
    expect((await attempt('192.0.2.1')).status).toBe(401);
    expect((await attempt('192.0.2.1')).status).toBe(429);
    expect(rateKey('::1')).toBe('0:0:0:0::/64');
    expect(rateKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(rateKey('64:ff9b:1:2:3:4:192.0.2.1')).toBe('64:ff9b:1:2::/64');
  });

  it('can be switched off', async () => {
    h = await harness(limited('enabled: false\n  public: { max: 1, window: 1m }'));
    expect((await h.request('/api/v1/overview')).status).toBe(200);
    expect((await h.request('/api/v1/overview')).status).toBe(200);
  });

  it('shares strict buckets between replicas on one database and resets with the window', async () => {
    const db = openDb('sqlite::memory:');
    await migrate(db.kysely);
    const a = new RateLimiter(db);
    const b = new RateLimiter(db);
    const bucket = { max: 2, window: 60_000 };
    const t = 1_700_000_000_000;
    expect(await a.take(a.shared, 'auth:1.2.3.4', bucket, t)).toBeNull();
    expect(await b.take(b.shared, 'auth:1.2.3.4', bucket, t + 1)).toBeNull();
    expect(await a.take(a.shared, 'auth:1.2.3.4', bucket, t + 2)).toBeGreaterThan(0);
    // Memory buckets are per replica.
    expect(await b.take(b.memory, 'public:1.2.3.4', { max: 1, window: 60_000 }, t)).toBeNull();
    expect(await a.take(a.memory, 'public:1.2.3.4', { max: 1, window: 60_000 }, t)).toBeNull();
    // A new window starts from zero.
    expect(await a.take(a.shared, 'auth:1.2.3.4', bucket, t + 60_000)).toBeNull();
    await a.prune(60_000, t + 10 * 60_000);
    expect(await db.kysely.selectFrom('rate_limits').selectAll().execute()).toEqual([]);
    await db.close();
  });

  it('forgets finished in-memory windows on every replica, not only with housekeeping on the leader', async () => {
    const store = new MemoryRateStore();
    await store.hit('public:192.0.2.1', 0);
    await store.hit('public:192.0.2.2', 0);
    expect(store.size).toBe(2);
    await store.hit('public:192.0.2.3', 60_000);
    expect(store.size).toBe(1);
  });
});
