import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/index.ts';
import { GroupService } from '../src/services/groups.ts';
import { MonitorService, SECRET_MASK } from '../src/services/monitors.ts';
import { TemplateService } from '../src/services/templates.ts';
import { log } from '../src/util/log.ts';
import { type Harness, harness } from './helpers.ts';

const open: Harness[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  // The replica that owns the database closes last.
  for (const h of open.splice(0).toReversed()) await h.close();
});

/** Two replicas on one database, like two pods on one Postgres. Only the first one closes it. */
async function replicas(): Promise<{ a: Harness; b: Harness }> {
  const a = await harness();
  open.push(a);
  const b = await harness(undefined, { db: { ...a.runtime.db, close: async () => {} } });
  open.push(b);
  return { a, b };
}

/** An API token that may use every MCP tool. */
async function adminToken(h: Harness, cookie: string): Promise<string> {
  const res = await h.request('/api/v1/admin/tokens', {
    method: 'POST',
    cookie,
    json: { name: 'mcp', scopes: ['admin'] },
  });
  return (await res.json()).token;
}

/** Calls an MCP tool on one replica and returns its result. */
async function callTool(h: Harness, token: string, name: string, args: object) {
  const res = await h.request('/mcp', {
    method: 'POST',
    token,
    headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    json: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  const text = await res.text();
  const data = text.startsWith('event:')
    ? text
        .split('\n')
        .find((l) => l.startsWith('data: '))
        ?.slice(6)
    : text;
  return JSON.parse(data ?? 'null').result as { isError?: boolean; content: { text: string }[] };
}

describe('replicas on one database', () => {
  it('pick up monitors that another replica creates, pauses, edits or deletes', async () => {
    const { a, b } = await replicas();
    const cookie = await a.login();
    const admin = (path: string, method: string, json?: unknown) =>
      a.request(`/api/v1/admin${path}`, { method, cookie, json });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    // b runs the checks; they are only counted here.
    const runs = vi.spyOn(b.runtime.scheduler, 'runNow').mockResolvedValue(null);
    const checked = () => new Set(runs.mock.calls.map(([m]) => m.id));
    await b.runtime.start();

    const spec = { id: 'db', name: 'Database', type: 'tcp', host: '127.0.0.1', port: 1 };
    expect((await admin('/monitors', 'POST', { group: 'Infra', spec })).status).toBe(201);
    expect((await admin('/monitors/web/pause', 'POST', { paused: true })).status).toBe(200);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(b.runtime.monitors.get('db')?.name).toBe('Database');
    expect(b.runtime.monitors.get('web')?.paused).toBe(true);
    expect((await b.request('/api/v1/services/db')).status).toBe(200);
    runs.mockClear();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(checked()).toEqual(new Set(['api', 'db']));

    // A new interval set through a moves b's timer for it.
    const edit = { group: 'Infra', spec: { ...spec, interval: '10s' } };
    expect((await admin('/monitors/db', 'PUT', edit)).status).toBe(200);
    await vi.advanceTimersByTimeAsync(15_000);
    runs.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs.mock.calls.filter(([m]) => m.id === 'db').length).toBeGreaterThanOrEqual(5);

    expect((await admin('/monitors/db', 'DELETE')).status).toBe(204);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(b.runtime.monitors.get('db')).toBeUndefined();
    expect((await b.request('/api/v1/services/db')).status).toBe(404);
    runs.mockClear();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(checked()).toEqual(new Set(['api']));
  });

  it('keep a secret that another replica changed when an edit sends the mask', async () => {
    const { a, b } = await replicas();
    const cookie = await a.login();
    const base = { id: 'o365', type: 'provider', provider: 'm365' };
    const spec = (name: string, clientSecret: string) => ({
      group: 'Web',
      spec: { ...base, name, m365: { tenantId: 't', clientId: 'c', clientSecret } },
    });
    const put = (h: Harness, json: unknown) =>
      h.request('/api/v1/admin/monitors/o365', { method: 'PUT', cookie, json });
    const stored = async () => {
      await a.runtime.monitors.reload();
      return a.runtime.monitors.require('o365').spec;
    };
    const created = await a.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: spec('Office', 'first'),
    });
    expect(created.status).toBe(201);
    await b.runtime.monitors.reload();

    // b still holds the first secret when it saves a new name with the mask.
    expect((await put(a, spec('Office', 'second'))).status).toBe(200);
    expect((await put(b, spec('Office 365', SECRET_MASK))).status).toBe(200);
    expect(await stored()).toMatchObject({ name: 'Office 365', m365: { clientSecret: 'second' } });

    // The same through MCP.
    expect((await put(a, spec('Office 365', 'third'))).status).toBe(200);
    const token = await adminToken(a, cookie);
    const call = await callTool(b, token, 'update_monitor', {
      id: 'o365',
      ...spec('Microsoft 365', SECRET_MASK),
    });
    expect(call.content[0]?.text).toContain('Monitor updated.');
    expect(await stored()).toMatchObject({ name: 'Microsoft 365', m365: { clientSecret: 'third' } });
  });

  it('act on monitors and groups that another replica has just created', async () => {
    const { a, b } = await replicas();
    const cookie = await a.login();
    const create = (h: Harness, id: string, group: object = { group: 'Jobs' }) =>
      h.request('/api/v1/admin/monitors', {
        method: 'POST',
        cookie,
        json: { ...group, spec: { id, name: `Job ${id}`, type: 'push' } },
      });
    vi.spyOn(b.runtime.scheduler, 'runNow').mockResolvedValue(null);

    // Each time, a creates what b uses next, and b has not refreshed since.
    expect((await create(a, 'nightly')).status).toBe(201);
    expect((await create(b, 'nightly')).status).toBe(409);
    expect((await create(a, 'backup', { group: 'Backups' })).status).toBe(201);
    expect((await create(b, 'restore', { groupId: 'backups' })).status).toBe(201);
    expect((await create(a, 'archive', { group: 'Archive' })).status).toBe(201);
    const mirror = await create(b, 'mirror', { group: 'Archive' });
    expect(await mirror.json()).toMatchObject({ groupId: 'archive' });
    const actions = [
      ['/push-token', 'POST', undefined, 200],
      ['/run', 'POST', undefined, 200],
      // Found, but it has nothing to probe.
      ['/software/refresh', 'POST', undefined, 400],
      ['/pause', 'POST', { paused: true }, 200],
      ['', 'DELETE', undefined, 204],
    ] as const;
    for (const [i, [path, method, json, status]] of actions.entries()) {
      expect((await create(a, `api-${i}`)).status).toBe(201);
      const res = await b.request(`/api/v1/admin/monitors/api-${i}${path}`, { method, cookie, json });
      expect(res.status).toBe(status);
    }
    const [entry] = await (await a.request('/api/v1/admin/audit', { cookie })).json();
    expect(entry.summary).toBe('Deleted monitor Job api-4');

    // The same through MCP.
    const token = await adminToken(a, cookie);
    const tools: [string, (id: string) => object][] = [
      // A new service can depend on it.
      [
        'create_monitor',
        (id) => ({ group: 'Jobs', spec: { id: `${id}-db`, name: 'DB', type: 'push', dependsOn: [id] } }),
      ],
      ['rotate_push_token', (id) => ({ id })],
      ['run_check', (id) => ({ id })],
      ['set_paused', (id) => ({ id, paused: true })],
      ['delete_monitor', (id) => ({ id })],
    ];
    for (const [i, [name, args]] of tools.entries()) {
      expect((await create(a, `mcp-${i}`)).status).toBe(201);
      const result = await callTool(b, token, name, args(`mcp-${i}`));
      expect(result).not.toHaveProperty('isError');
    }
    expect((await create(a, 'mcp-5')).status).toBe(201);
    const refresh = await callTool(b, token, 'refresh_software', { id: 'mcp-5' });
    expect(refresh.content[0]?.text).toBe('service "mcp-5" has no software block');
  });

  it('apply maintenance edits to the stored window, not to a stale copy', async () => {
    const { a, b } = await replicas();
    const cookie = await a.login();
    const admin = (h: Harness, path: string, method: string, json?: unknown) =>
      h.request(`/api/v1/admin/maintenance${path}`, { method, cookie, json });
    const now = Date.now();
    const window = (title: string) => ({
      title,
      startsAt: new Date(now + 3_600_000).toISOString(),
      endsAt: new Date(now + 7_200_000).toISOString(),
      notify: false,
    });
    const w = await (await admin(a, '', 'POST', window('Upgrade'))).json();
    await b.runtime.maintenance.reload();

    // b still holds the old title when it changes the description.
    expect((await admin(a, `/${w.id}`, 'PUT', { title: 'Database upgrade' })).status).toBe(200);
    const edited = await (await admin(b, `/${w.id}`, 'PUT', { description: 'Writes pause.' })).json();
    expect(edited).toMatchObject({ title: 'Database upgrade', description: 'Writes pause.' });
    // Also when a's edit lands after b has read the window, but before b writes.
    const reload = b.runtime.maintenance.reload.bind(b.runtime.maintenance);
    vi.spyOn(b.runtime.maintenance, 'reload').mockImplementationOnce(async (at) => {
      await reload(at);
      expect((await admin(a, `/${w.id}`, 'PUT', { title: 'Database upgrade, part 1' })).status).toBe(200);
    });
    const raced = await (await admin(b, `/${w.id}`, 'PUT', { description: 'Reads pause too.' })).json();
    expect(raced).toMatchObject({ title: 'Database upgrade, part 1', description: 'Reads pause too.' });
    const moved = await (await admin(b, `/${w.id}`, 'PUT', { services: ['web'] })).json();
    expect(moved).toMatchObject({
      title: 'Database upgrade, part 1',
      services: [{ id: 'web', name: 'Website' }],
    });
    // A window completed through a is completed for b as well.
    const done = { status: 'completed', message: 'Done.', notify: false };
    expect((await admin(a, `/${w.id}/updates`, 'POST', done)).status).toBe(200);
    const again = { status: 'in_progress', message: 'Again.', notify: false };
    expect((await admin(b, `/${w.id}/updates`, 'POST', again)).status).toBe(409);
    // b can delete a window it has not loaded yet.
    const fresh = await (await admin(a, '', 'POST', window('Patch day'))).json();
    expect((await admin(b, `/${fresh.id}`, 'DELETE')).status).toBe(204);
    const [entry] = await (await a.request('/api/v1/admin/audit', { cookie })).json();
    expect(entry.summary).toBe('Deleted maintenance “Patch day”');
  });
});

/** A database whose queries answer only when the test says so, in any order. */
function deferredDb() {
  const answers: ((rows: unknown[]) => void)[] = [];
  const query: object = new Proxy(
    {},
    {
      get: (_, key) =>
        key === 'execute' ? () => new Promise((resolve) => answers.push(resolve)) : () => query,
    },
  );
  const db = { kind: 'postgres', kysely: { selectFrom: () => query }, pool: null, close: async () => {} };
  return { db: db as unknown as Db, answers };
}

describe('refreshed caches', () => {
  it('keep the newest list when an older reload finishes last', async () => {
    const spec = JSON.stringify({ id: 'db', name: 'Database', type: 'tcp', host: 'h', port: 1 });
    const caches: [(db: Db) => { reload(): Promise<void>; list(): unknown[] }, object][] = [
      [
        (db) => new MonitorService(db),
        { id: 'db', name: 'Database', group_id: 'web', spec, source: 'db', paused: 0, position: 0 },
      ],
      [
        (db) => new GroupService(db),
        { id: 'web', name: 'Web', description: null, collapsed: 0, hide_unless_degraded: 0, position: 0 },
      ],
      [
        (db) => new TemplateService(db),
        { id: 'outage', kind: 'incident', name: 'Outage', title: 'Outage', body: '', services: '[]' },
      ],
    ];
    for (const [make, row] of caches) {
      const { db, answers } = deferredDb();
      const cache = make(db);
      // A periodic reload is still running when a change made here reloads again.
      const older = cache.reload();
      const newer = cache.reload();
      answers[1]?.([row]);
      await newer;
      answers[0]?.([]);
      await older;
      expect(cache.list()).toHaveLength(1);
    }
  });

  it('report an invalid stored monitor once, not at every refresh', async () => {
    const h = await harness();
    open.push(h);
    const errors = vi.spyOn(log, 'error').mockImplementation(() => {});
    const reported = () =>
      errors.mock.calls.filter(([msg]) => msg === 'stored monitor spec is invalid, skipping');
    const setSpec = (spec: string) =>
      h.runtime.db.kysely.updateTable('monitors').set({ spec }).where('id', '=', 'api').execute();
    const { spec } = await h.runtime.db.kysely
      .selectFrom('monitors')
      .select('spec')
      .where('id', '=', 'api')
      .executeTakeFirstOrThrow();
    await setSpec('{"id":"api"}');
    for (let i = 0; i < 3; i++) await h.runtime.monitors.reload();
    expect(reported()).toHaveLength(1);
    expect(h.runtime.monitors.get('api')).toBeUndefined();
    // Reported again when it breaks again after a fix.
    await setSpec(spec);
    await h.runtime.monitors.reload();
    expect(h.runtime.monitors.get('api')).toBeDefined();
    await setSpec('{"id":"api"}');
    await h.runtime.monitors.reload();
    expect(reported()).toHaveLength(2);
  });
});
