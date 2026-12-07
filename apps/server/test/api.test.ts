import type { AppVersion, Incident, Maintenance, Overview, ServiceDetail } from '@heartline/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config/load.ts';
import { BASE_CONFIG, type Harness, harness } from './helpers.ts';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.close();
});

describe('OpenAPI', () => {
  it('describes every /api/v1 route the server registers', async () => {
    const res = await h.request('/api/v1/openapi.json');
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { openapi: string; paths: Record<string, Record<string, unknown>> };
    expect(doc.openapi).toBe('3.1.0');
    const documented = new Set(
      Object.entries(doc.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)),
    );
    const registered = h.app.routes
      .filter((r) => r.path.startsWith('/api/v1/') && r.method !== 'ALL' && !r.path.endsWith('/*'))
      .map(
        (r) =>
          `${r.method} ${r.path.replace(/:([a-z]+)\{[^}]*\}/g, '{$1}.svg').replace(/:([a-z]+)/g, '{$1}')}`,
      );
    expect(registered.length).toBeGreaterThan(30);
    const missing = [...new Set(registered)].filter((r) => !documented.has(r));
    expect(missing).toEqual([]);
    const docs = await h.request('/api/docs');
    expect(docs.status).toBe(200);
    expect(await docs.text()).toContain('/api/v1/software');
  });

  it('reports its own version, and the Node.js one only to signed-in users', async () => {
    const v = (await (await h.request('/api/v1/version')).json()) as AppVersion;
    expect(v.name).toBe('heartline');
    expect(v.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(v.node).toBeUndefined();
    const cookie = await h.login();
    const signedIn = (await (await h.request('/api/v1/version', { cookie })).json()) as AppVersion;
    expect(signedIn.node).toBe(process.versions.node);
  });
});

describe('incident and maintenance editing', () => {
  it('edits incident fields without posting an update', async () => {
    const cookie = await h.login();
    const created = (await (
      await h.request('/api/v1/admin/incidents', {
        method: 'POST',
        cookie,
        json: { title: 'Slow', message: 'Looking', services: ['web'], notify: false },
      })
    ).json()) as Incident;
    const res = await h.request(`/api/v1/admin/incidents/${created.id}`, {
      method: 'PATCH',
      cookie,
      json: { title: 'Slow API', impact: 'major', services: ['api'] },
    });
    expect(res.status).toBe(200);
    const edited = (await res.json()) as Incident;
    expect(edited).toMatchObject({ title: 'Slow API', impact: 'major' });
    expect(edited.services.map((s) => s.id)).toEqual(['api']);
    expect(edited.updates).toHaveLength(1);
    expect(
      (await h.request(`/api/v1/admin/incidents/${created.id}`, { method: 'PATCH', cookie, json: {} }))
        .status,
    ).toBe(400);
    expect(
      (
        await h.request(`/api/v1/admin/incidents/${created.id}`, {
          method: 'PATCH',
          cookie,
          json: { services: ['nope'] },
        })
      ).status,
    ).toBe(404);
  });

  it('edits and fetches maintenance windows', async () => {
    const cookie = await h.login();
    const now = Date.now();
    const created = (await (
      await h.request('/api/v1/admin/maintenance', {
        method: 'POST',
        cookie,
        json: {
          title: 'Patch night',
          startsAt: new Date(now + 3_600_000).toISOString(),
          endsAt: new Date(now + 7_200_000).toISOString(),
          services: ['web'],
        },
      })
    ).json()) as Maintenance;
    const one = await h.request(`/api/v1/maintenance/${created.id}`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as Maintenance).title).toBe('Patch night');
    expect((await h.request('/api/v1/maintenance/nope')).status).toBe(404);

    const res = await h.request(`/api/v1/admin/maintenance/${created.id}`, {
      method: 'PUT',
      cookie,
      json: {
        title: 'Patch night (moved)',
        endsAt: new Date(now + 10_800_000).toISOString(),
        recurrence: 'FREQ=WEEKLY',
        services: [],
      },
    });
    expect(res.status).toBe(200);
    const edited = (await res.json()) as Maintenance;
    expect(edited).toMatchObject({
      title: 'Patch night (moved)',
      endsAt: now + 10_800_000,
      recurrence: 'FREQ=WEEKLY',
      services: [],
    });
    expect(
      (
        await h.request(`/api/v1/admin/maintenance/${created.id}`, {
          method: 'PUT',
          cookie,
          json: { endsAt: new Date(now).toISOString() },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.request(`/api/v1/admin/maintenance/${created.id}`, {
          method: 'PUT',
          cookie,
          json: { recurrence: 'FREQ=NEVER' },
        })
      ).status,
    ).toBe(400);
  });
});

describe('maintenance recurrence validation', () => {
  it('refuses rules it cannot run with 400, and only maps recurrence errors to it', async () => {
    const cookie = await h.login();
    const start = Date.now() + 3_600_000;
    const create = (recurrence: string) =>
      h.request('/api/v1/admin/maintenance', {
        method: 'POST',
        cookie,
        json: {
          title: 'Patches',
          startsAt: new Date(start).toISOString(),
          endsAt: new Date(start + 3_600_000).toISOString(),
          recurrence,
          notify: false,
        },
      });
    const hour = new Date(start).getUTCHours();
    const weekday = (after: number) =>
      ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][(new Date(start).getUTCDay() + after) % 7];
    for (const rule of [
      'FREQ=WEEKLY;BYDAY=SO', // no such weekday
      'FREQ=WEEKLY;INTERVAL=0',
      'FREQ=WEEKLY;INTERVAL=abc',
      'FREQ=DAILY;COUNT=abc',
      'FREQ=SECONDLY',
      'FREQ=MINUTELY;INTERVAL=30',
      'FREQ=HOURLY;BYMINUTE=0,30',
      'FREQ=WEEKLY;TZID=Europe/Berlin',
      'FREQ=NEVER',
      // Never happens: rrule would search until the year 9999, or forever.
      'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30',
      'FREQ=HOURLY;BYMONTH=2;BYMONTHDAY=30',
      'FREQ=HOURLY;BYWEEKNO=53;BYMONTH=6',
      `FREQ=HOURLY;INTERVAL=24;BYHOUR=${(hour + 3) % 24}`,
      `FREQ=HOURLY;INTERVAL=2;BYHOUR=${(hour + 1) % 24}`,
      `FREQ=HOURLY;INTERVAL=168;BYDAY=${weekday(1)}`,
      `FREQ=DAILY;INTERVAL=7;BYDAY=${weekday(1)}`,
      'FREQ=HOURLY;BYSETPOS=2',
      'FREQ=DAILY;BYHOUR=1,13;BYSETPOS=3',
      'FREQ=DAILY;BYMINUTE=0,30;BYSETPOS=3',
      'FREQ=WEEKLY;BYDAY=MO;BYSETPOS=2',
      'FREQ=DAILY;BYHOUR=0,2,4,6,8,10,12,14,16,18,20,22,23;BYMINUTE=0,30', // 26 a day
    ]) {
      const t = performance.now();
      const res = await create(rule);
      expect([rule, res.status]).toEqual([rule, 400]);
      expect((await res.json()).error).toMatch(/^invalid recurrence: /);
      // About 30 ms each; the bound only has to catch a walk to the year 9999, with room for a busy CI machine.
      expect([rule, performance.now() - t < 3000]).toEqual([rule, true]);
    }
    for (const rule of [
      'FREQ=HOURLY;INTERVAL=6',
      'RRULE:FREQ=MONTHLY;BYDAY=1SA',
      'FREQ=WEEKLY;BYDAY=SU',
      'FREQ=MINUTELY;INTERVAL=120', // every two hours
      `FREQ=HOURLY;INTERVAL=24;BYHOUR=${hour}`,
      `FREQ=DAILY;INTERVAL=7;BYDAY=${weekday(0)}`,
      'FREQ=DAILY;BYHOUR=1,13;BYSETPOS=2',
      'FREQ=DAILY;BYHOUR=2;BYMINUTE=0,30',
      'FREQ=DAILY;BYHOUR=2;BYMINUTE=0,30;BYSETPOS=2',
      'FREQ=WEEKLY;BYDAY=SA,SU;BYHOUR=0,6,12,18;BYMINUTE=0,15,30,45;BYSECOND=0', // 16 a day
      'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;BYSETPOS=-1',
      'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
    ])
      expect([rule, (await create(rule)).status]).toEqual([rule, 201]);

    const w = (await (await create('FREQ=WEEKLY')).json()) as Maintenance;
    const put = (id: string, json: object) =>
      h.request(`/api/v1/admin/maintenance/${id}`, { method: 'PUT', cookie, json });
    expect((await put(w.id, { recurrence: 'FREQ=WEEKLY;BYDAY=XX' })).status).toBe(400);
    expect((await put(w.id, { services: ['invalid-db'] })).status).toBe(404);
    expect((await put('invalid-id', { title: 'x' })).status).toBe(404);
  });
});

describe('admin hardening', () => {
  it('refuses all=true for non-admin token holders instead of narrowing silently', async () => {
    const cookie = await h.login();
    const { token } = (await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie,
        json: { name: 'r', scopes: ['read'] },
      })
    ).json()) as { token: string };
    expect((await h.request('/api/v1/admin/tokens?all=true', { token })).status).toBe(403);
    expect((await h.request('/api/v1/admin/tokens?all=true', { cookie })).status).toBe(200);
  });

  it('rejects unknown notifiers and purges references when a monitor is deleted', async () => {
    const cookie = await h.login();
    const bad = await h.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: { group: 'X', spec: { id: 'x', name: 'X', type: 'tcp', host: 'h', port: 1, notify: ['nope'] } },
    });
    expect(bad.status).toBe(400);
    const invalid = await h.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: { group: 'X', spec: { id: 'x', name: 'X', type: 'tcp', host: 'h', port: 'nope' } },
    });
    expect(invalid.status).toBe(400);
    const body = (await invalid.json()) as { error: string; issues: { path: string; message: string }[] };
    expect(body.error).toBeTruthy();
    expect(body.issues.map((i) => i.path)).toContain('spec.port');
    expect(
      (
        await h.request('/api/v1/admin/monitors', {
          method: 'POST',
          cookie,
          json: { group: 'X', spec: { id: 'x', name: 'X', type: 'tcp', host: 'h', port: 1 } },
        })
      ).status,
    ).toBe(201);
    await h.request('/api/v1/admin/incidents', {
      method: 'POST',
      cookie,
      json: { title: 'X down', message: 'm', services: ['x'], notify: false },
    });
    expect((await h.request('/api/v1/admin/monitors/x', { cookie })).status).toBe(200);
    expect((await h.request('/api/v1/admin/monitors/x', { method: 'DELETE', cookie })).status).toBe(204);
    const links = await h.runtime.db.kysely
      .selectFrom('incident_services')
      .selectAll()
      .where('monitor_id', '=', 'x')
      .execute();
    expect(links).toEqual([]);
    expect((await h.request('/api/v1/admin/monitors/x', { cookie })).status).toBe(404);
  });
});

describe('check now', () => {
  it('reports a check that could not be recorded as an error, not as already running', async () => {
    const cookie = await h.login();
    vi.spyOn(h.runtime.engine, 'record').mockRejectedValueOnce(new Error('database is gone'));
    const res = await h.request('/api/v1/admin/monitors/api/run', { method: 'POST', cookie });
    expect(res.status).toBe(500);
  });

  it('keeps the schedule after a check that could not be recorded', async () => {
    await h.runtime.applyConfig(parseConfig(BASE_CONFIG.replace('port: 1 }', 'port: 1, interval: 1s }'), {}));
    const engine = h.runtime.engine;
    const recordNow = engine.record.bind(engine);
    let failed = false;
    const calls = vi.spyOn(engine, 'record').mockImplementation(async (m, ...rest) => {
      if (m.id !== 'api' || failed) return recordNow(m, ...rest);
      failed = true;
      throw new Error('database is gone');
    });
    await h.runtime.start();
    await vi.waitFor(
      () => expect(calls.mock.calls.filter(([m]) => m.id === 'api').length).toBeGreaterThan(1),
      { timeout: 10_000, interval: 50 },
    );
  });
});

describe('history ranges', () => {
  it('ends the overview and service history on the requested day', async () => {
    const overview = (await (await h.request('/api/v1/overview?days=7&to=2026-01-31')).json()) as Overview;
    const bars = overview.groups.flatMap((g) => g.services)[0]?.bars ?? [];
    expect(bars.map((b) => b.day)).toEqual([
      '2026-01-25',
      '2026-01-26',
      '2026-01-27',
      '2026-01-28',
      '2026-01-29',
      '2026-01-30',
      '2026-01-31',
    ]);
    expect(overview.site.theme).toBe('green');

    const detail = (await (
      await h.request('/api/v1/services/web?days=3&to=2026-01-31')
    ).json()) as ServiceDetail;
    expect(detail.bars.map((b) => b.day)).toEqual(['2026-01-29', '2026-01-30', '2026-01-31']);
    expect(detail.rangeStart).toBe(Date.parse('2026-01-29T00:00:00Z'));
    expect(detail.rangeEnd).toBe(Date.parse('2026-02-01T00:00:00Z') - 1);

    const csv = await (await h.request('/api/v1/report.csv?days=2&to=2026-01-31')).text();
    const webDays = csv
      .split('\n')
      .filter((l) => l.startsWith('web,'))
      .map((l) => l.split(',')[1]);
    expect(webDays).toEqual(['2026-01-30', '2026-01-31']);
  });

  it('treats a day in the future as today and rejects anything that is not a date', async () => {
    const future = (await (
      await h.request('/api/v1/services/web?days=1&to=2999-01-01')
    ).json()) as ServiceDetail;
    expect(future.rangeEnd).toBeLessThanOrEqual(Date.now());
    expect((await h.request('/api/v1/overview?to=yesterday')).status).toBe(400);
    expect((await h.request('/api/v1/overview?to=2026-02-31')).status).toBe(400);
  });
});

describe('incident history paging', () => {
  it('pages with a cursor and filters by text, impact, service and state', async () => {
    const cookie = await h.login();
    const make = async (title: string, impact: string, services: string[]) => {
      // Incidents from the same millisecond list in the order of their random ids; each gets its own.
      const t = Date.now();
      while (Date.now() === t) await new Promise((r) => setTimeout(r, 1));
      return h.request('/api/v1/admin/incidents', {
        method: 'POST',
        cookie,
        json: { title, message: 'm', impact, services, notify: false },
      });
    };
    for (let i = 0; i < 5; i++)
      await make(`Outage ${i}`, i % 2 ? 'major' : 'degraded', i < 2 ? ['api'] : ['web']);
    await make('Slow_search 100%', 'partial', []);
    // Resolve all but the last one.
    const all: Incident[] = await (await h.request('/api/v1/incidents?limit=50')).json();
    for (const i of all.slice(1))
      await h.request(`/api/v1/admin/incidents/${i.id}/updates`, {
        method: 'POST',
        cookie,
        json: { status: 'resolved', message: 'ok', notify: false },
      });

    const first = await h.request('/api/v1/incidents?state=resolved&limit=2');
    const page1: Incident[] = await first.json();
    const cursor = first.headers.get('x-next-cursor');
    expect(page1).toHaveLength(2);
    expect(cursor).toBe(`${page1[1]!.createdAt}:${page1[1]!.id}`);
    const page2: Incident[] = await (
      await h.request(`/api/v1/incidents?state=resolved&limit=2&before=${encodeURIComponent(cursor!)}`)
    ).json();
    const page3res = await h.request(
      `/api/v1/incidents?state=resolved&limit=2&before=${encodeURIComponent(`${page2[1]!.createdAt}:${page2[1]!.id}`)}`,
    );
    const page3: Incident[] = await page3res.json();
    expect(page3res.headers.get('x-next-cursor')).toBeNull();
    const ids = [...page1, ...page2, ...page3].map((i) => i.id);
    expect(new Set(ids).size).toBe(5);
    expect(ids).toEqual(all.slice(1).map((i) => i.id));

    const titles = async (q: string) =>
      ((await (await h.request(`/api/v1/incidents?${q}`)).json()) as Incident[]).map((i) => i.title);
    expect(await titles('q=outage%203')).toEqual(['Outage 3']);
    // LIKE wildcards in the search are literal.
    expect(await titles('q=_search%20100%25')).toEqual(['Slow_search 100%']);
    expect(await titles('q=%25')).toEqual(['Slow_search 100%']);
    expect(await titles('impact=major')).toEqual(['Outage 3', 'Outage 1']);
    expect(await titles('service=api')).toEqual(['Outage 1', 'Outage 0']);
    expect(await titles('state=open')).toEqual(['Slow_search 100%']);

    // Numbers out of range fall back to the defaults instead of failing.
    for (const q of ['limit=0.5', 'limit=-1', 'limit=abc', `before=${'9'.repeat(20)}:x`]) {
      const res = await h.request(`/api/v1/incidents?${q}`);
      expect([q, res.status, (await res.json()).length]).toEqual([q, 200, 6]);
    }
  });
});

describe('request bodies', () => {
  it('refuses bodies over 1 MB without reading them, also without a credential', async () => {
    const big = JSON.stringify({ components: ['x'.repeat(1024 * 1024)] });
    const json = { 'content-type': 'application/json' };
    const prefs = await h.request('/api/v1/subscribers/me', { method: 'PATCH', headers: json, body: big });
    expect(prefs.status).toBe(413);
    expect((await prefs.json()).error).toMatch(/too large/);
    const signIn = await h.request('/api/auth/sign-in/email', { method: 'POST', headers: json, body: big });
    expect(signIn.status).toBe(413);
    // Over a real connection, with and without Content-Length.
    const url = `http://127.0.0.1:${h.runtime.env.port}/api/v1/subscribers/confirm`;
    expect((await fetch(url, { method: 'POST', headers: json, body: big })).status).toBe(413);
    const chunks = Array.from({ length: 40 }, () => new TextEncoder().encode('x'.repeat(64 * 1024)));
    const streamed = await fetch(url, {
      method: 'POST',
      headers: json,
      body: new ReadableStream({
        pull(ctrl) {
          const next = chunks.pop();
          if (next) ctrl.enqueue(next);
          else ctrl.close();
        },
      }),
      duplex: 'half',
    } as RequestInit);
    expect(streamed.status).toBe(413);
    // A normal body reaches the route, which refuses the missing token.
    const small = await h.request('/api/v1/subscribers/me', { method: 'PATCH', json: { events: [] } });
    expect((await small.json()).error).toMatch(/link is invalid/);
  });
});
