import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Incident, type Overview, type ServiceDetail, monitorSpecSchema } from '@heartline/shared';
import type { Kysely, Transaction } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config/load.ts';
import type { Database } from '../src/db/schema.ts';
import { type Harness, ADMIN, BASE, BASE_CONFIG, harness } from './helpers.ts';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.close();
});

const record = (
  id: string,
  status: 'up' | 'degraded' | 'down' | 'unknown',
  at = Date.now(),
  latency: number | null = 100,
) =>
  h.runtime.engine.record(
    h.runtime.monitors.require(id),
    { status, latencyMs: latency, message: status === 'up' ? 'ok' : 'HTTP 502' },
    at,
  );

describe('status engine', () => {
  it('builds the overview with day bars and a headline', async () => {
    await record('web', 'up');
    await record('api', 'up');
    let o = (await (await h.request('/api/v1/overview?days=7')).json()) as Overview;
    expect(o.status).toBe('operational');
    expect(o.headline).toBe('All systems operational');
    expect(o.groups[0]?.services[0]?.bars).toHaveLength(7);
    expect(o.groups[0]?.services[0]?.bars.at(-1)).toMatchObject({
      state: 'operational',
      uptime: 100,
      checks: 1,
    });

    await record('web', 'down', Date.now() + 1);
    await record('web', 'down', Date.now() + 2);
    o = (await (await h.request('/api/v1/overview?days=7')).json()) as Overview;
    expect(o.status).toBe('down');
    expect(o.summary).toMatch(/Website is affected/);
    expect(o.groups[0]?.services[0]?.bars.at(-1)?.state).toBe('down');
  });

  it('prunes raw results past the retention and keeps the daily bars', async () => {
    const now = Date.now();
    const limit = now - 30 * 86_400_000;
    await record('web', 'up', limit - 1);
    await record('web', 'up', limit);
    await record('web', 'up', now);
    expect(await h.runtime.engine.pruneRawResults(30, now)).toBe(1);
    const db = h.runtime.db.kysely;
    const left = await db
      .selectFrom('check_results')
      .select('checked_at')
      .where('monitor_id', '=', 'web')
      .execute();
    expect(left.map((r) => r.checked_at).toSorted((a, b) => a - b)).toEqual([limit, now]);
    const days = await db
      .selectFrom('daily_rollups')
      .select('checks')
      .where('monitor_id', '=', 'web')
      .execute();
    expect(days.reduce((sum, d) => sum + d.checks, 0)).toBe(3);
  });

  it('notifies after the threshold, opens and resolves an automatic incident', async () => {
    const t = Date.now();
    await record('web', 'up', t);
    await record('web', 'down', t + 1);
    expect(h.sent).toHaveLength(0);
    await record('web', 'down', t + 2);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.url).toBe('https://hooks.example/teams');
    expect(JSON.stringify(h.sent[0]?.body)).toContain('Website is down');
    let incidents = (await (await h.request('/api/v1/incidents?active=true')).json()) as Incident[];
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ automatic: true, impact: 'major', status: 'investigating' });

    await record('web', 'up', t + 3);
    expect(JSON.stringify(h.sent[1]?.body)).toContain('Website recovered');
    incidents = (await (await h.request('/api/v1/incidents?active=true')).json()) as Incident[];
    expect(incidents).toHaveLength(0);
  });

  it('compares with the status shown before a spell of unknown results', async () => {
    const t = Date.now();
    const alerts = () => h.sent.map((s) => JSON.stringify(s.body).match(/Website (is down|recovered)/)?.[0]);
    // One failure is below the threshold of 2, so the site still showed operational.
    await record('web', 'up', t);
    await record('web', 'down', t + 1);
    await record('web', 'unknown', t + 2);
    await record('web', 'down', t + 3);
    expect(alerts()).toEqual(['Website is down']);
    expect(await h.runtime.incidents.openAutomatic('web')).toBeTruthy();
    await record('web', 'up', t + 4);
    // No recovery for an outage that was never shown.
    await record('web', 'down', t + 5);
    await record('web', 'unknown', t + 6);
    await record('web', 'up', t + 7);
    expect(alerts()).toEqual(['Website is down', 'Website recovered']);
    // Paused while down by an older version, which left the automatic incident open: it closes once the
    // service is back.
    await record('web', 'down', t + 8);
    await record('web', 'down', t + 9);
    await h.runtime.db.kysely
      .updateTable('monitor_state')
      .set({ status: 'paused', consecutive_failures: 0 })
      .where('monitor_id', '=', 'web')
      .execute();
    await h.runtime.engine.setPausedState({ id: 'web', name: 'Website' }, false);
    expect(await h.runtime.incidents.openAutomatic('web')).toBeTruthy();
    await record('web', 'down', t + 10);
    await record('web', 'unknown', t + 11);
    await record('web', 'up', t + 12);
    expect(await h.runtime.incidents.openAutomatic('web')).toBeUndefined();
    expect(alerts()).toEqual(['Website is down', 'Website recovered', 'Website is down']);
  });

  it('resolves the automatic incident of a service that is paused, deleted or dropped from status.yaml', async () => {
    const cookie = await h.login();
    const openAutomatic = async () =>
      ((await (await h.request('/api/v1/incidents?active=true')).json()) as Incident[]).filter(
        (i) => i.automatic,
      );
    const t = Date.now() - 10_000;
    await record('api', 'up', t);
    await record('web', 'up', t);
    await record('web', 'down', t + 1);
    await record('web', 'down', t + 2);
    const [paused] = await openAutomatic();
    expect(paused?.title).toBe('Website is unavailable');
    await h.request('/api/v1/admin/monitors/web/pause', { method: 'POST', cookie, json: { paused: true } });
    expect(await openAutomatic()).toEqual([]);
    const resolved = (await (await h.request(`/api/v1/incidents/${paused?.id}`)).json()) as Incident;
    expect(resolved.updates[0]).toMatchObject({
      status: 'resolved',
      message: 'Automatic checks were paused.',
    });

    const spec = { id: 'tmp', name: 'Temp', type: 'tcp', host: '127.0.0.1', port: 1, autoIncident: true };
    await h.request('/api/v1/admin/monitors', { method: 'POST', cookie, json: { group: 'Infra', spec } });
    await record('tmp', 'up', t);
    await record('tmp', 'down', t + 1);
    await record('tmp', 'down', t + 2);
    expect((await openAutomatic()).map((i) => i.title)).toEqual(['Temp is unavailable']);
    expect((await h.request('/api/v1/admin/monitors/tmp', { method: 'DELETE', cookie })).status).toBe(204);
    expect(await openAutomatic()).toEqual([]);
    const o = (await (await h.request('/api/v1/overview')).json()) as Overview;
    expect(o.headline).toBe('All systems operational');

    await h.request('/api/v1/admin/monitors/web/pause', { method: 'POST', cookie, json: { paused: false } });
    await record('web', 'down', t + 3);
    await record('web', 'down', t + 4);
    const [dropped] = await openAutomatic();
    expect(dropped?.title).toBe('Website is unavailable');
    await h.runtime.applyConfig(parseConfig(BASE_CONFIG.replace(/      - \{ id: web.*\n/, ''), {}));
    expect(await openAutomatic()).toEqual([]);
    // Its history is kept until the purge, so the incident still names it.
    const closed = (await (await h.request(`/api/v1/incidents/${dropped?.id}`)).json()) as Incident;
    expect(closed.updates[0]?.message).toBe('The service is no longer monitored.');
    expect(closed.services.map((s) => s.name)).toEqual(['Website']);
  });

  it('resolves an open automatic incident on recovery after autoIncident is turned off', async () => {
    const t = Date.now() - 10_000;
    await record('web', 'up', t);
    await record('web', 'down', t + 1);
    await record('web', 'down', t + 2);
    const open = await h.runtime.incidents.openAutomatic('web');
    expect(open?.title).toBe('Website is unavailable');
    const incident = async () =>
      (await (await h.request(`/api/v1/incidents/${open?.id}`)).json()) as Incident;
    const { parseConfig } = await import('../src/config/load.ts');
    const off = BASE_CONFIG.replace('autoIncident: true', 'autoIncident: false');
    await h.runtime.applyConfig(parseConfig(off, {}));
    await record('web', 'degraded', t + 3);
    expect((await incident()).services).toMatchObject([{ id: 'web', status: 'degraded' }]);
    await record('web', 'up', t + 4);
    expect(await h.runtime.incidents.openAutomatic('web')).toBeUndefined();
    expect((await incident()).updates[0]).toMatchObject({
      status: 'resolved',
      message: 'Automatic checks are passing again.',
    });
    // Turned off, a new failure opens none.
    await record('web', 'down', t + 5);
    await record('web', 'down', t + 6);
    expect(await h.runtime.incidents.openAutomatic('web')).toBeUndefined();
  });

  it('does not record a check run by hand on a paused service', async () => {
    const cookie = await h.login();
    const spec = {
      id: 'tmp',
      name: 'Temp',
      type: 'tcp',
      host: '127.0.0.1',
      port: 1,
      failureThreshold: 1,
      autoIncident: true,
    };
    await h.request('/api/v1/admin/monitors', { method: 'POST', cookie, json: { group: 'Infra', spec } });
    await h.request('/api/v1/admin/monitors/tmp/pause', { method: 'POST', cookie, json: { paused: true } });
    const run = await h.request('/api/v1/admin/monitors/tmp/run', { method: 'POST', cookie });
    expect(await run.json()).toMatchObject({ status: 'down' });
    const state = await h.runtime.db.kysely
      .selectFrom('monitor_state')
      .select('status')
      .where('monitor_id', '=', 'tmp')
      .executeTakeFirst();
    expect(state?.status).toBe('paused');
    const checks = await h.runtime.db.kysely
      .selectFrom('check_results')
      .select('status')
      .where('monitor_id', '=', 'tmp')
      .execute();
    expect(checks).toEqual([]);
    expect(await h.runtime.incidents.openAutomatic('tmp')).toBeUndefined();
  });

  it('drops a check that was still running when its service was paused or deleted', async () => {
    const cookie = await h.login();
    let requested = Promise.withResolvers<void>();
    let answer = () => {};
    const srv = createServer((_req, res) => {
      answer = () => res.writeHead(500).end();
      requested.resolve();
    }).listen(0, '127.0.0.1');
    await once(srv, 'listening');
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
      const spec = { id: 'slow', name: 'Slow', type: 'http', url, failureThreshold: 1, autoIncident: true };
      await h.request('/api/v1/admin/monitors', { method: 'POST', cookie, json: { group: 'Infra', spec } });
      const k = h.runtime.db.kysely;
      const rows = async () => ({
        state: await k
          .selectFrom('monitor_state')
          .select('status')
          .where('monitor_id', '=', 'slow')
          .execute(),
        checks: await k
          .selectFrom('check_results')
          .select('status')
          .where('monitor_id', '=', 'slow')
          .execute(),
      });

      let run = h.runtime.scheduler.runNow(h.runtime.monitors.require('slow'));
      await requested.promise;
      await h.request('/api/v1/admin/monitors/slow/pause', {
        method: 'POST',
        cookie,
        json: { paused: true },
      });
      answer();
      expect((await run)?.status).toBe('down');
      expect(await rows()).toEqual({ state: [{ status: 'paused' }], checks: [] });
      expect(await h.runtime.incidents.openAutomatic('slow')).toBeUndefined();

      await h.request('/api/v1/admin/monitors/slow/pause', {
        method: 'POST',
        cookie,
        json: { paused: false },
      });
      requested = Promise.withResolvers();
      run = h.runtime.scheduler.runNow(h.runtime.monitors.require('slow'));
      await requested.promise;
      await h.request('/api/v1/admin/monitors/slow', { method: 'DELETE', cookie });
      answer();
      await run;
      expect(await rows()).toEqual({ state: [], checks: [] });
    } finally {
      srv.close();
    }
  });

  it('keeps a check that ends while its service is removed from opening an automatic incident', async () => {
    const cookie = await h.login();
    let requested = Promise.withResolvers<void>();
    let answer = () => {};
    const srv = createServer((_req, res) => {
      answer = () => res.writeHead(500).end();
      requested.resolve();
    }).listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const { monitors, scheduler } = h.runtime;
    // The check ends after the open automatic incident was resolved, before the service's rows are deleted.
    let run: Promise<unknown> = Promise.resolve();
    const resolve = monitors.beforeRemove;
    monitors.beforeRemove = async (m) => {
      await resolve(m);
      answer();
      await run;
    };
    const active = async () =>
      (await (await h.request('/api/v1/incidents?active=true')).json()) as Incident[];
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
      const spec = { id: 'slow', name: 'Slow', type: 'http', url, failureThreshold: 1, autoIncident: true };
      await h.request('/api/v1/admin/monitors', { method: 'POST', cookie, json: { group: 'Infra', spec } });
      run = scheduler.runNow(monitors.require('slow'));
      await requested.promise;
      expect((await h.request('/api/v1/admin/monitors/slow', { method: 'DELETE', cookie })).status).toBe(204);
      expect(await active()).toEqual([]);

      const slow = `      - { id: slow, name: Slow, type: http, url: "${url}", failureThreshold: 1, autoIncident: true }\n`;
      await h.runtime.applyConfig(parseConfig(BASE_CONFIG.replace('notifiers:', `${slow}notifiers:`), {}));
      requested = Promise.withResolvers();
      run = scheduler.runNow(monitors.require('slow'));
      await requested.promise;
      await h.runtime.applyConfig(parseConfig(BASE_CONFIG, {}));
      expect(monitors.get('slow')).toBeUndefined();
      expect(await active()).toEqual([]);
    } finally {
      srv.close();
    }
  });

  it('suppresses alerts during maintenance and excludes it from uptime', async () => {
    const cookie = await h.login();
    const now = Date.now();
    const res = await h.request('/api/v1/admin/maintenance', {
      method: 'POST',
      cookie,
      json: {
        title: 'Upgrade',
        startsAt: new Date(now - 60_000).toISOString(),
        endsAt: new Date(now + 3_600_000).toISOString(),
        services: ['web'],
        notify: false,
      },
    });
    expect(res.status).toBe(201);
    await record('web', 'down', now);
    await record('web', 'down', now + 1);
    expect(h.sent).toHaveLength(0);
    const d = (await (await h.request('/api/v1/services/web?days=1')).json()) as ServiceDetail;
    expect(d.status).toBe('maintenance');
    expect(d.bars.at(-1)?.state).toBe('maintenance');
    expect(d.uptime).toBeNull();
  });

  it('alerts when a service is still down after maintenance, but not when it comes back fine', async () => {
    const cookie = await h.login();
    const t0 = Date.now() - 3_600_000;
    const at = (minute: number) => t0 + minute * 60_000;
    const heard: string[] = [];
    h.runtime.engine.transitionListeners.push(async (e) => {
      heard.push(`${e.service.id}: ${e.from} → ${e.to}`);
    });
    // Each step has its own ten-minute window from the given minute, finished by hand at a set time.
    const window = async (from: number) =>
      (
        await h.request('/api/v1/admin/maintenance', {
          method: 'POST',
          cookie,
          json: {
            title: 'Upgrade',
            startsAt: new Date(at(from)).toISOString(),
            endsAt: new Date(at(from + 10)).toISOString(),
            services: ['web'],
            notify: false,
          },
        })
      ).json();
    const end = (id: string, minute: number) =>
      h.runtime.maintenance.addUpdate(
        id,
        { status: 'completed', message: 'Done', notify: false },
        null,
        at(minute),
      );

    // The upgrade broke the site: down during the window and still down after it.
    const broken = await window(0);
    await record('web', 'down', at(1));
    await record('web', 'down', at(2));
    expect(h.sent).toHaveLength(0);
    await end(broken.id, 5);
    expect(await record('web', 'down', at(6))).toEqual({ from: 'maintenance', to: 'down' });
    expect(h.sent).toHaveLength(1);
    expect(JSON.stringify(h.sent[0]?.body)).toContain('Website is down');
    expect(heard).toEqual(['web: maintenance → down']);

    // Back to normal after the window: nothing to say.
    await record('web', 'up', at(7));
    const fine = await window(10);
    await record('web', 'down', at(11));
    await end(fine.id, 15);
    expect(await record('web', 'up', at(16))).toEqual({ from: 'maintenance', to: 'operational' });
    expect(h.sent).toHaveLength(2);
    expect(heard).toEqual(['web: maintenance → down', 'web: down → operational']);

    // An unreadable check right after the window: what counts is the window, not the failures in it.
    const again = await window(20);
    await record('web', 'down', at(21));
    await end(again.id, 25);
    await record('web', 'unknown', at(26));
    expect(await record('web', 'down', at(27))).toEqual({ from: 'unknown', to: 'down' });
    expect(h.sent).toHaveLength(3);
    const fixed = await window(30);
    await record('web', 'down', at(31));
    await end(fixed.id, 35);
    await record('web', 'unknown', at(36));
    expect(await record('web', 'up', at(37))).toEqual({ from: 'unknown', to: 'operational' });
    expect(h.sent).toHaveLength(3);
    expect(heard).toEqual(['web: maintenance → down', 'web: down → operational', 'web: maintenance → down']);
  });

  it('serves fine-grained latency for short ranges and daily points beyond raw retention', async () => {
    const t = Date.now();
    await record('web', 'down', t - 3 * 3_600_000, null);
    await record('web', 'up', t - 3_600_000, 100);
    await record('web', 'up', t - 3_600_000 + 1000, 300);
    await record('web', 'up', t, 50);
    const week = (await (await h.request('/api/v1/services/web?days=7')).json()) as ServiceDetail;
    expect(week.seriesBucketMs).toBe(42 * 60_000);
    expect(week.series.map((p) => p.avgLatencyMs)).toEqual([null, 200, 50]);
    expect(week.series.map((p) => p.state)).toEqual(['down', 'operational', 'operational']);
    expect(week.series[0]).toMatchObject({ checks: 1, down: 1 });
    expect(week.series[1]?.highLatencyMs).toBe(300);
    const quarter = (await (await h.request('/api/v1/services/web?days=90')).json()) as ServiceDetail;
    expect(quarter.seriesBucketMs).toBe(86_400_000);
    expect(quarter.series).toHaveLength(90);
  });

  it('marks failures in the trace by when maintenance ran, not by the windows of today', async () => {
    const cookie = await h.login();
    const now = Date.now();
    const HOUR = 3_600_000;
    const window = (startsAt: number, endsAt: number) =>
      h.request('/api/v1/admin/maintenance', {
        method: 'POST',
        cookie,
        json: {
          title: 'Upgrade',
          startsAt: new Date(startsAt).toISOString(),
          endsAt: new Date(endsAt).toISOString(),
          services: ['api'],
          notify: false,
        },
      });
    const states = async () =>
      ((await (await h.request('/api/v1/services/api?days=1')).json()) as ServiceDetail).series.map(
        (p) => p.state,
      );
    await window(now - 3 * HOUR, now - 2 * HOUR);
    await record('api', 'down', now - 5 * HOUR);
    await record('api', 'down', now - 2.5 * HOUR);
    expect(await states()).toEqual(['down', 'maintenance']);

    // Once the window is completed, and while another one runs.
    await h.runtime.maintenance.tick(now);
    expect(await states()).toEqual(['down', 'maintenance']);
    await window(now - 60_000, now + HOUR);
    await h.runtime.maintenance.tick(now);
    expect(await states()).toEqual(['down', 'maintenance']);
  });

  it('exports a CSV report', async () => {
    await record('web', 'up');
    const res = await h.request('/api/v1/services/web/report.csv?days=2');
    expect(res.headers.get('content-type')).toContain('text/csv');
    const lines = (await res.text()).trim().split('\n');
    expect(lines[0]).toMatch(/^service,day,state,uptime_percent/);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatch(/^web,\d{4}-\d{2}-\d{2},operational,100,1,1,0,0,0,100,/);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="web-2d.csv"');
    // An unknown service is a plain 404, and what the path says never reaches the header.
    for (const id of ['nope%22%3B%20x%3D', 'nope%0d%0aX-Evil:%201']) {
      const missing = await h.request(`/api/v1/services/${id}/report.csv`);
      expect(missing.status).toBe(404);
      expect(missing.headers.get('content-disposition')).toBeNull();
    }
  });
});

describe('auth and permissions', () => {
  it('protects admin routes and accepts the seeded admin', async () => {
    expect((await h.request('/api/v1/admin/monitors')).status).toBe(401);
    const cookie = await h.login();
    const me = await (await h.request('/api/v1/me', { cookie })).json();
    expect(me).toMatchObject({ email: ADMIN.email, role: 'admin' });
    expect((await h.request('/api/v1/admin/monitors', { cookie })).status).toBe(200);
  });

  it('rejects wrong passwords and self-signup', async () => {
    await expect(h.login(ADMIN.email, 'wrong-password-123')).rejects.toThrow(/401/);
    // A valid address, so the request gets past validation to the sign-up check itself.
    const account = { email: 'new.user@example.com', password: 'long-enough-password', name: 'New user' };
    const res = await h.request('/api/auth/sign-up/email', { method: 'POST', json: account });
    expect(res.status).toBe(404);
    // The route is not served, and better-auth refuses sign-ups as well.
    await expect(h.runtime.auth.api.signUpEmail({ body: account })).rejects.toMatchObject({
      body: { code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED' },
    });
    await expect(h.login(account.email, account.password)).rejects.toThrow(/401/);
  });

  it('enforces API token scopes', async () => {
    const cookie = await h.login();
    const read = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie,
        json: { name: 'r', scopes: ['read'] },
      })
    ).json();
    const write = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie,
        json: { name: 'w', scopes: ['write'] },
      })
    ).json();
    expect(read.token).toMatch(/^hl_/);
    const incident = { title: 'Slow', message: 'Investigating', services: ['web'] };
    expect(
      (await h.request('/api/v1/admin/incidents', { method: 'POST', token: read.token, json: incident }))
        .status,
    ).toBe(403);
    expect(
      (await h.request('/api/v1/admin/incidents', { method: 'POST', token: write.token, json: incident }))
        .status,
    ).toBe(201);
    expect((await h.request('/api/v1/admin/users', { token: write.token })).status).toBe(403);
    expect(
      (
        await h.request('/api/v1/admin/tokens', {
          method: 'POST',
          token: write.token,
          json: { name: 'x', scopes: ['read'] },
        })
      ).status,
    ).toBe(403);
    expect((await h.request('/api/v1/admin/monitors', { token: 'hl_invalid' })).status).toBe(401);

    expect((await h.request(`/api/v1/admin/tokens/${read.id}`, { method: 'DELETE', cookie })).status).toBe(
      204,
    );
    expect((await h.request('/api/v1/admin/monitors', { token: read.token })).status).toBe(401);
  });

  it('accepts the Bearer scheme in any case', async () => {
    const cookie = await h.login();
    const { token } = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie,
        json: { name: 'r', scopes: ['read'] },
      })
    ).json();
    for (const scheme of ['bearer', 'BEARER', 'Bearer'])
      expect(
        (await h.request('/api/v1/admin/monitors', { headers: { authorization: `${scheme}  ${token}` } }))
          .status,
      ).toBe(200);
  });

  it('lets a token below admin revoke only itself', async () => {
    const cookie = await h.login();
    const create = async (scopes: string[]) =>
      (
        await h.request('/api/v1/admin/tokens', { method: 'POST', cookie, json: { name: 't', scopes } })
      ).json();
    const read = await create(['read']);
    const write = await create(['write']);
    const admin = await create(['admin']);
    const revoke = (id: string, token: string) =>
      h.request(`/api/v1/admin/tokens/${id}`, { method: 'DELETE', token });

    expect((await revoke(admin.id, read.token)).status).toBe(403);
    expect((await revoke(admin.id, write.token)).status).toBe(403);
    expect((await h.request('/api/v1/admin/monitors', { token: admin.token })).status).toBe(200);
    expect((await revoke(read.id, read.token)).status).toBe(204);
    expect((await h.request('/api/v1/admin/monitors', { token: read.token })).status).toBe(401);
    // Admin tokens keep managing every token, like an admin session.
    expect((await revoke(write.id, admin.token)).status).toBe(204);
  });

  it('caps what a viewer can do and grant', async () => {
    const cookie = await h.login();
    const created = await h.request('/api/v1/admin/users', {
      method: 'POST',
      cookie,
      json: { email: 'viewer@test.local', name: 'Viewer', password: 'viewer-password-123', role: 'viewer' },
    });
    expect(created.status).toBe(201);
    const viewer = await h.login('viewer@test.local', 'viewer-password-123');
    expect(
      (
        await h.request('/api/v1/admin/tokens', {
          method: 'POST',
          cookie: viewer,
          json: { name: 'x', scopes: ['write'] },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.request('/api/v1/admin/incidents', {
          method: 'POST',
          cookie: viewer,
          json: { title: 't', message: 'm' },
        })
      ).status,
    ).toBe(403);
    expect((await h.request('/api/v1/admin/monitors', { cookie: viewer })).status).toBe(200);
  });

  it('accepts cookie writes only from the status page itself', async () => {
    const cookie = await h.login();
    // A form on a sibling subdomain: the SameSite=Lax cookie is sent, and the text/plain body is JSON.
    const forged = (headers: Record<string, string>) =>
      h.app.request(`${BASE}/api/v1/admin/users`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'text/plain', ...headers },
        body: JSON.stringify({
          email: 'evil@x.test',
          name: 'Evil',
          password: 'evil-password-123',
          role: 'admin',
        }),
      });
    const blog = await forged({ origin: 'http://blog.localhost:3999' });
    expect(blog.status).toBe(403);
    expect(await blog.text()).toMatch(/status page/);
    expect((await forged({ 'sec-fetch-site': 'same-site' })).status).toBe(403);
    const run = { method: 'POST', cookie, headers: { origin: 'https://evil.example' } };
    expect((await h.request('/api/v1/admin/monitors/web/run', run)).status).toBe(403);
    const users = await (await h.request('/api/v1/admin/users', { cookie })).json();
    expect(users.map((u: { email: string }) => u.email)).toEqual([ADMIN.email]);

    // The status page, browsers that only say same-origin, scripts (neither header) and API tokens still can.
    expect((await h.request('/api/v1/admin/monitors/web/run', { method: 'POST', cookie })).status).toBe(200);
    for (const headers of [{ cookie, 'sec-fetch-site': 'same-origin' }, { cookie }]) {
      const res = await h.app.request(`${BASE}/api/v1/admin/monitors/web/run`, { method: 'POST', headers });
      expect(res.status).toBe(200);
    }
    const { token } = await (
      await h.request('/api/v1/admin/tokens', {
        method: 'POST',
        cookie,
        json: { name: 'ci', scopes: ['write'] },
      })
    ).json();
    const viaToken = await h.app.request(`${BASE}/api/v1/admin/monitors/web/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(viaToken.status).toBe(200);
  });

  it('prevents admins from demoting themselves', async () => {
    const cookie = await h.login();
    const me = await (await h.request('/api/v1/me', { cookie })).json();
    const res = await h.request(`/api/v1/admin/users/${me.id}`, {
      method: 'PATCH',
      cookie,
      json: { role: 'viewer' },
    });
    expect(res.status).toBe(400);
  });
});

describe('monitors via API', () => {
  it('creates, edits, pauses and deletes UI monitors but not config ones', async () => {
    const cookie = await h.login();
    const spec = { id: 'dns', name: 'DNS', type: 'dns', host: 'example.com' };
    expect(
      (await h.request('/api/v1/admin/monitors', { method: 'POST', cookie, json: { group: 'Infra', spec } }))
        .status,
    ).toBe(201);
    expect(
      (await h.request('/api/v1/admin/monitors', { method: 'POST', cookie, json: { group: 'Infra', spec } }))
        .status,
    ).toBe(409);
    const edited = await h.request('/api/v1/admin/monitors/dns', {
      method: 'PUT',
      cookie,
      json: { group: 'Infra', spec: { ...spec, name: 'Resolver' } },
    });
    expect((await edited.json()).name).toBe('Resolver');
    expect(
      (
        await h.request('/api/v1/admin/monitors/web', {
          method: 'PUT',
          cookie,
          json: { group: 'Web', spec: { id: 'web', name: 'x', type: 'icmp', host: 'h' } },
        })
      ).status,
    ).toBe(409);
    expect((await h.request('/api/v1/admin/monitors/web', { method: 'DELETE', cookie })).status).toBe(409);
    const paused = await (
      await h.request('/api/v1/admin/monitors/dns/pause', { method: 'POST', cookie, json: { paused: true } })
    ).json();
    expect(paused).toMatchObject({ paused: true, status: 'paused' });
    const o = (await (await h.request('/api/v1/overview')).json()) as Overview;
    expect(o.groups.map((g) => g.name)).toEqual(['Web', 'Infra']);
    expect((await h.request('/api/v1/admin/monitors/dns', { method: 'DELETE', cookie })).status).toBe(204);
  });

  it('validates plugin monitors against the manifest', async () => {
    const cookie = await h.login();
    const res = await h.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: { group: 'X', spec: { id: 'p', name: 'P', type: 'plugin', plugin: 'echo-json', args: {} } },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/missing required arg/);
    const test = await (
      await h.request('/api/v1/admin/plugins/test', {
        method: 'POST',
        cookie,
        json: { plugin: 'echo-json', args: { status: 'up' } },
      })
    ).json();
    expect(test).toMatchObject({ status: 'up', latencyMs: 42 });
  });

  it('reconciles config changes without touching UI monitors', async () => {
    const cookie = await h.login();
    await h.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: { group: 'Infra', spec: { id: 'ui', name: 'UI', type: 'icmp', host: 'h' } },
    });
    await h.runtime.applyConfig(parseConfig(BASE_CONFIG.replace(/      - \{ id: api.*\n/, ''), {}));
    expect(
      h.runtime.monitors
        .list()
        .map((m) => m.id)
        .toSorted(),
    ).toEqual(['ui', 'web']);
  });
});

const withoutApi = BASE_CONFIG.replace(/ {6}- \{ id: api.*\n/, '');
/** Rows that belong to the api monitor. */
const rows = async (table: string, column = 'monitor_id') =>
  (
    await (h.runtime.db.kysely as Kysely<any>)
      .selectFrom(table)
      .select(column)
      .where(column, '=', 'api')
      .execute()
  ).length;
/** Runs `between` when the next transaction starts, like another replica writing in the meantime. */
const beforeNextTransaction = (between: () => Promise<unknown>) => {
  const db = h.runtime.db.kysely;
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementationOnce(() => {
    const builder = transaction();
    const execute = builder.execute.bind(builder);
    return Object.assign(builder, {
      execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) => {
        await between();
        return execute(fn);
      },
    });
  });
};

describe('monitors removed from status.yaml', () => {
  it('are hidden, keep their history for the raw retention period and come back with it', async () => {
    const cookie = await h.login();
    await record('api', 'down');
    const incident = (await (
      await h.request('/api/v1/admin/incidents', {
        method: 'POST',
        cookie,
        json: { title: 'API down', message: 'Looking into it', services: ['api'], notify: false },
      })
    ).json()) as Incident;
    const window = await (
      await h.request('/api/v1/admin/maintenance', {
        method: 'POST',
        cookie,
        json: {
          title: 'Upgrade',
          startsAt: new Date(Date.now() + 86_400_000),
          endsAt: new Date(Date.now() + 90_000_000),
          services: ['api'],
          notify: false,
        },
      })
    ).json();

    await h.runtime.applyConfig(parseConfig(withoutApi, {}));
    expect(h.runtime.monitors.list().map((m) => m.id)).toEqual(['web']);
    expect((await h.request('/api/v1/services/api')).status).toBe(404);
    expect(await rows('check_results')).toBe(1);
    expect(await rows('daily_rollups')).toBe(1);
    const audit = await (await h.request('/api/v1/admin/audit?entityId=api', { cookie })).json();
    expect(audit).toMatchObject([
      { action: 'monitor.delete', summary: 'Removed monitor API from status.yaml' },
    ]);
    // Incidents and maintenance still name it and can be edited.
    const shown = (await (await h.request(`/api/v1/incidents/${incident.id}`)).json()) as Incident;
    expect(shown.services).toMatchObject([{ id: 'api', name: 'API' }]);
    const edited = await h.request(`/api/v1/admin/incidents/${incident.id}`, {
      method: 'PATCH',
      cookie,
      json: { title: 'API was down', services: ['api'] },
    });
    expect(edited.status).toBe(200);
    const resolved = await h.request(`/api/v1/admin/incidents/${incident.id}/updates`, {
      method: 'POST',
      cookie,
      json: {
        status: 'resolved',
        message: 'Fixed',
        notify: false,
        services: [{ id: 'api', status: 'operational' }],
      },
    });
    expect(resolved.status).toBe(200);
    const moved = await h.request(`/api/v1/admin/maintenance/${window.id}`, {
      method: 'PUT',
      cookie,
      json: { title: 'Database upgrade', services: ['api'] },
    });
    expect(moved.status).toBe(200);
    expect((await moved.json()).services).toEqual([{ id: 'api', name: 'API' }]);

    await h.runtime.applyConfig(parseConfig(BASE_CONFIG, {}));
    expect(h.runtime.monitors.list().map((m) => m.id)).toEqual(['web', 'api']);
    const back = (await (await h.request('/api/v1/services/api')).json()) as ServiceDetail;
    expect(back.checks.map((c) => c.status)).toEqual(['down']);
    expect(back.incidents.map((i) => i.title)).toEqual(['API was down']);

    await h.runtime.applyConfig(parseConfig(withoutApi, {}));
    await h.runtime.start();
    await h.runtime.scheduler.housekeeping(Date.now() + 29 * 86_400_000);
    expect(await rows('monitors', 'id')).toBe(1);
    await h.runtime.scheduler.housekeeping(Date.now() + 31 * 86_400_000);
    expect(await rows('monitors', 'id')).toBe(0);
    expect(await rows('daily_rollups')).toBe(0);
    expect(await rows('incident_services')).toBe(0);
  });

  it('can be taken over by a monitor created in the UI', async () => {
    const cookie = await h.login();
    await record('api', 'up');
    await h.runtime.applyConfig(parseConfig(withoutApi, {}));
    const res = await h.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: { group: 'Web', spec: { id: 'api', name: 'API', type: 'tcp', host: '127.0.0.1', port: 2 } },
    });
    expect(res.status).toBe(201);
    expect(h.runtime.monitors.require('api').source).toBe('db');
    expect(await rows('check_results')).toBe(1);
  });

  it('do not hand their push URL to a monitor that takes over the id', async () => {
    const token = 'fixed-token-of-the-backup-job';
    const withPush = BASE_CONFIG.replace(
      '    monitors:\n',
      `    monitors:\n      - { id: backup, name: Backup, type: push, token: ${token} }\n`,
    );
    await h.runtime.applyConfig(parseConfig(withPush, {}));
    expect((await h.request(`/api/v1/push/${token}`)).status).toBe(200);
    await h.runtime.applyConfig(parseConfig(BASE_CONFIG, {}));
    // Like MCP create_monitor, which does not issue a new push URL.
    const spec = monitorSpecSchema.parse({ id: 'backup', name: 'Backup', type: 'push' });
    await h.runtime.monitors.create(spec, h.runtime.monitors.require('web').groupId);
    expect((await h.request(`/api/v1/push/${token}`)).status).toBe(404);
  });

  it('hand their fixed push URL to the monitor they were renamed to, and take it back', async () => {
    const token = 'fixed-token-of-the-backup-job';
    const named = (id: string) =>
      BASE_CONFIG.replace(
        '    monitors:\n',
        `    monitors:\n      - { id: ${id}, name: Backup, type: push, token: ${token} }\n`,
      );
    const pushedTo = async () => {
      expect((await h.request(`/api/v1/push/${token}`)).status).toBe(200);
      const results = await h.runtime.db.kysely.selectFrom('check_results').select('monitor_id').execute();
      return results.map((r) => r.monitor_id).toSorted();
    };
    await h.runtime.applyConfig(parseConfig(named('backup'), {}));
    expect(await pushedTo()).toEqual(['backup']);
    await h.runtime.applyConfig(parseConfig(named('nightly'), {}));
    expect(await pushedTo()).toEqual(['backup', 'nightly']);
    await h.runtime.applyConfig(parseConfig(named('backup'), {}));
    expect(await pushedTo()).toEqual(['backup', 'backup', 'nightly']);
  });

  it('are not deleted when they came back in the meantime', async () => {
    await record('api', 'up');
    await h.runtime.applyConfig(parseConfig(withoutApi, {}));
    // status.yaml brings it back after the purge looked for removed monitors, before it deletes them.
    beforeNextTransaction(() => h.runtime.applyConfig(parseConfig(BASE_CONFIG, {})));
    expect(await h.runtime.monitors.purgeRemoved(Date.now() + 1)).toBe(0);
    expect(h.runtime.monitors.list().map((m) => m.id)).toEqual(['web', 'api']);
    expect(await rows('check_results')).toBe(1);
  });

  it('are reported by the one instance that removed them', async () => {
    const config = parseConfig(withoutApi, {});
    let other: unknown;
    // Another replica applies the same file after this one read the monitors, before it writes.
    beforeNextTransaction(async () => {
      other = await h.runtime.monitors.reconcile(config);
    });
    expect(await h.runtime.monitors.reconcile(config)).toEqual([]);
    expect(other).toEqual([{ id: 'api', name: 'API' }]);
  });
});

describe('incidents via API', () => {
  it('posts updates, resolves and notifies', async () => {
    const cookie = await h.login();
    const created = (await (
      await h.request('/api/v1/admin/incidents', {
        method: 'POST',
        cookie,
        json: { title: 'Slow sync', message: 'Looking into it', services: ['web'], impact: 'degraded' },
      })
    ).json()) as Incident;
    expect(h.sent).toHaveLength(1);
    const updated = (await (
      await h.request(`/api/v1/admin/incidents/${created.id}/updates`, {
        method: 'POST',
        cookie,
        json: { status: 'resolved', message: 'Fixed', notify: false },
      })
    ).json()) as Incident;
    expect(updated.status).toBe('resolved');
    expect(updated.resolvedAt).not.toBeNull();
    expect(updated.updates.map((u) => u.status)).toEqual(['resolved', 'investigating']);
    expect(updated.updates[0]?.author).toBe('Admin');
    expect(h.sent).toHaveLength(1);
    const rss = await (await h.request('/api/v1/incidents.rss')).text();
    expect(rss).toContain('<title>Slow sync (Resolved)</title>');
  });
});

describe('private status page', () => {
  it('requires sign-in for public routes but keeps bootstrap routes open', async () => {
    await h.close();
    h = await harness(
      BASE_CONFIG.replace(
        'site: { title: Test status, timezone: UTC }',
        'site: { title: Test status, timezone: UTC, public: false }',
      ),
    );
    expect((await h.request('/api/v1/overview')).status).toBe(401);
    expect((await h.request('/api/v1/site')).status).toBe(200);
    const cookie = await h.login();
    expect((await h.request('/api/v1/overview', { cookie })).status).toBe(200);
  });
});
