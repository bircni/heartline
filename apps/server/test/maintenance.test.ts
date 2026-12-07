import type { Maintenance } from '@heartline/shared';
import type { Kysely } from 'kysely';
// oxlint-disable-next-line import/default
import rrulePkg from 'rrule';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/index.ts';
import { migrate, migrateTo } from '../src/db/migrations.ts';
import { MaintenanceService } from '../src/services/maintenance.ts';
import { BASE_CONFIG, type Harness, harness } from './helpers.ts';

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Titles of the maintenance messages sent to the Teams stub, in order. */
const sentTitles = () =>
  h!.sent.map(
    (m) =>
      (m.body as { attachments: { content: { body: { text: string }[] } }[] }).attachments[0]!.content
        .body[0]!.text,
  );

async function setup() {
  h = await harness();
  const cookie = await h.login();
  const req = (path: string, method = 'GET', body?: unknown) =>
    h!.request(`/api/v1${path}`, { method, cookie, json: body });
  return { req, m: h.runtime.maintenance };
}

describe('maintenance lifecycle', () => {
  it('reminds, starts and completes a one-off window once each', async () => {
    const { req, m } = await setup();
    const t0 = Date.now();
    const start = t0 + 2 * HOUR;
    const w: Maintenance = await (
      await req('/admin/maintenance', 'POST', {
        title: 'DB upgrade',
        description: 'Writes **pause** briefly.',
        startsAt: new Date(start).toISOString(),
        endsAt: new Date(start + HOUR).toISOString(),
        services: ['web'],
      })
    ).json();
    expect(w).toMatchObject({ status: 'scheduled', active: false, updates: [] });
    expect(sentTitles()).toEqual(['Maintenance scheduled: DB upgrade']);

    await m.tick(start - 2 * HOUR + MIN); // too early for the reminder
    await m.tick(start - 30 * MIN);
    await m.tick(start - 29 * MIN);
    await m.tick(start + MIN);
    expect(m.get(w.id, start + MIN)).toMatchObject({ status: 'in_progress', active: true });
    expect(m.isActive('web', start + MIN)).toBe(true);
    await m.tick(start + 2 * MIN);
    await m.tick(start + HOUR + MIN);
    await m.tick(start + HOUR + 2 * MIN);
    const done = m.get(w.id, start + HOUR + 2 * MIN);
    expect(done).toMatchObject({ status: 'completed', completedAt: start + HOUR, active: false });
    expect(done.updates.map((u) => u.status)).toEqual(['completed', 'in_progress']);
    expect(sentTitles()).toEqual([
      'Maintenance scheduled: DB upgrade',
      'Maintenance starts soon: DB upgrade',
      'Maintenance started: DB upgrade',
      'Maintenance completed: DB upgrade',
    ]);

    // Completed windows take no more updates and are listed as past.
    expect(
      (await req(`/admin/maintenance/${w.id}/updates`, 'POST', { status: 'verifying', message: 'x' })).status,
    ).toBe(409);
  });

  it('takes manual updates, completes at the planned end even while verifying, and ends early by hand', async () => {
    const { req, m } = await setup();
    const now = Date.now();
    const mk = async (title: string) =>
      (await (
        await req('/admin/maintenance', 'POST', {
          title,
          startsAt: new Date(now - MIN).toISOString(),
          endsAt: new Date(now + HOUR).toISOString(),
          notify: false,
        })
      ).json()) as Maintenance;
    const a = await mk('Verify me');
    await m.tick(now);
    const verifying: Maintenance = await (
      await req(`/admin/maintenance/${a.id}/updates`, 'POST', {
        status: 'verifying',
        message: 'Checking the result',
        notify: false,
      })
    ).json();
    expect(verifying.status).toBe('verifying');
    await m.tick(now + HOUR + MIN);
    expect(m.get(a.id, now + HOUR + MIN).status).toBe('completed');

    const b = await mk('Done early');
    await req(`/admin/maintenance/${b.id}/updates`, 'POST', {
      status: 'completed',
      message: 'All done',
      notify: false,
    });
    expect(m.get(b.id).active).toBe(false);
    expect(m.isActive('web')).toBe(false);
    expect(
      ((await (await req('/maintenance?state=past')).json()) as Maintenance[]).map((x) => x.title),
    ).toContain('Done early');
  });

  it('runs recurring windows by themselves and refuses manual updates on them', async () => {
    const { req, m } = await setup();
    const day = 24 * HOUR;
    const first = Math.ceil(Date.now() / day) * day + 2 * HOUR; // 02:00 UTC tomorrow
    const w: Maintenance = await (
      await req('/admin/maintenance', 'POST', {
        title: 'Nightly backup',
        startsAt: new Date(first).toISOString(),
        endsAt: new Date(first + 30 * MIN).toISOString(),
        recurrence: 'FREQ=DAILY',
        notify: false,
      })
    ).json();
    expect(
      (await req(`/admin/maintenance/${w.id}/updates`, 'POST', { status: 'verifying', message: 'x' })).status,
    ).toBe(409);
    for (const d of [0, 1]) {
      const s = first + d * day;
      await m.tick(s - 30 * MIN);
      await m.tick(s + MIN);
      await m.tick(s + 2 * MIN);
      expect(m.get(w.id, s + MIN)).toMatchObject({ status: 'in_progress', active: true });
      await m.tick(s + 31 * MIN);
      await m.tick(s + 32 * MIN);
    }
    expect(m.get(w.id, first + day + 40 * MIN)).toMatchObject({
      status: 'scheduled',
      nextStartsAt: first + 2 * day,
    });
    expect(sentTitles()).toEqual([
      'Maintenance starts soon: Nightly backup',
      'Maintenance started: Nightly backup',
      'Maintenance completed: Nightly backup',
      'Maintenance starts soon: Nightly backup',
      'Maintenance started: Nightly backup',
      'Maintenance completed: Nightly backup',
    ]);
    const audit = await (await req('/admin/audit?entityType=maintenance')).json();
    expect(audit.filter((e: { actor: { via: string } }) => e.actor.via === 'system')).toHaveLength(4);
  });

  it('schedules a running window again when it is moved into the future', async () => {
    const { req, m } = await setup();
    const now = Date.now();
    const w: Maintenance = await (
      await req('/admin/maintenance', 'POST', {
        title: 'Postponed',
        startsAt: new Date(now - 5 * MIN).toISOString(),
        endsAt: new Date(now + HOUR).toISOString(),
        services: ['web'],
        notify: false,
      })
    ).json();
    await m.tick(now);
    expect(m.get(w.id, now)).toMatchObject({ status: 'in_progress', active: true });

    const later = now + 7 * 24 * HOUR;
    const moved: Maintenance = await (
      await req(`/admin/maintenance/${w.id}`, 'PUT', {
        startsAt: new Date(later).toISOString(),
        endsAt: new Date(later + HOUR).toISOString(),
      })
    ).json();
    expect(moved).toMatchObject({ status: 'scheduled', active: false, startedAt: null });
    expect(moved.updates.map((u) => u.status)).toEqual(['scheduled', 'in_progress']);
    await m.tick(now + MIN);
    expect(m.isActive('web', now + 24 * HOUR)).toBe(false);
    await m.tick(later + MIN);
    expect(m.get(w.id, later + MIN)).toMatchObject({ status: 'in_progress', active: true });
    expect(sentTitles()).toEqual(['Maintenance started: Postponed', 'Maintenance started: Postponed']);
  });

  it('schedules a window again when it is moved on a replica that has not seen it start yet', async () => {
    const { req, m } = await setup();
    const replica = new MaintenanceService(h!.runtime.db, h!.runtime.monitors);
    const now = Date.now();
    const w: Maintenance = await (
      await req('/admin/maintenance', 'POST', {
        title: 'Postponed',
        startsAt: new Date(now + MIN).toISOString(),
        endsAt: new Date(now + HOUR).toISOString(),
        services: ['web'],
        notify: false,
      })
    ).json();
    await replica.reload(now);
    await m.tick(now + 2 * MIN); // the leader starts it
    expect(m.get(w.id, now + 2 * MIN).status).toBe('in_progress');

    const later = now + 7 * 24 * HOUR;
    const moved = await replica.update(
      w.id,
      { startsAt: new Date(later), endsAt: new Date(later + HOUR) },
      now + 3 * MIN,
    );
    expect(moved).toMatchObject({ status: 'scheduled', active: false, startedAt: null });
    await m.reload(now + 3 * MIN);
    expect(m.isActive('web', now + 24 * HOUR)).toBe(false);
    expect(m.get(w.id, now + 3 * MIN).updates.map((u) => u.status)).toEqual(['scheduled', 'in_progress']);
  });

  it('keeps a window started early running when an edit does not move it later', async () => {
    const { req, m } = await setup();
    const now = Date.now();
    const startsAt = new Date(now + 30 * MIN).toISOString();
    const endsAt = new Date(now + 2 * HOUR).toISOString();
    const w: Maintenance = await (
      await req('/admin/maintenance', 'POST', {
        title: 'Upgrade',
        startsAt,
        endsAt,
        services: ['web'],
        notify: false,
      })
    ).json();
    const started: Maintenance = await (
      await req(`/admin/maintenance/${w.id}/updates`, 'POST', {
        status: 'in_progress',
        message: 'Starting early',
        notify: false,
      })
    ).json();
    expect(started).toMatchObject({ status: 'in_progress', active: true });

    // A rename over MCP, the web form sending the unchanged times again, and more time at the end.
    for (const edit of [
      { title: 'Renamed' },
      { title: 'Upgrade', description: null, startsAt, endsAt, recurrence: null, services: ['web'] },
      { endsAt: new Date(now + 3 * HOUR).toISOString() },
    ]) {
      const edited: Maintenance = await (await req(`/admin/maintenance/${w.id}`, 'PUT', edit)).json();
      expect(edited).toMatchObject({ status: 'in_progress', active: true, startedAt: started.startedAt });
      expect(edited.updates.map((u) => u.status)).toEqual(['in_progress']);
      expect(m.isActive('web')).toBe(true);
    }
  });

  it('keeps a window finished early completed until it is moved later', async () => {
    const { req, m } = await setup();
    const now = Date.now();
    const startsAt = new Date(now - 30 * MIN).toISOString();
    const endsAt = new Date(now + HOUR).toISOString();
    const w: Maintenance = await (
      await req('/admin/maintenance', 'POST', {
        title: 'Upgrade',
        startsAt,
        endsAt,
        services: ['web'],
        notify: false,
      })
    ).json();
    await req(`/admin/maintenance/${w.id}/updates`, 'POST', {
      status: 'completed',
      message: 'Done early',
      notify: false,
    });

    for (const edit of [
      { title: 'Renamed' },
      { title: 'Upgrade', description: null, startsAt, endsAt, recurrence: null, services: ['web'] },
      { endsAt: new Date(now + 30 * MIN).toISOString() },
    ]) {
      const edited: Maintenance = await (await req(`/admin/maintenance/${w.id}`, 'PUT', edit)).json();
      expect(edited).toMatchObject({ status: 'completed', active: false });
      expect(m.isActive('web')).toBe(false);
    }
    await m.tick(now + MIN);
    expect(m.get(w.id, now + MIN).updates.map((u) => u.status)).toEqual(['completed']);

    const later = now + 7 * 24 * HOUR;
    const moved: Maintenance = await (
      await req(`/admin/maintenance/${w.id}`, 'PUT', {
        startsAt: new Date(later).toISOString(),
        endsAt: new Date(later + HOUR).toISOString(),
      })
    ).json();
    expect(moved).toMatchObject({ status: 'scheduled', active: false, completedAt: null });
    expect(sentTitles()).toEqual([]);
  });

  it('announces a recurring window whose first occurrence is already over', async () => {
    const { req } = await setup();
    const first = Date.now() - 3 * 24 * HOUR;
    await req('/admin/maintenance', 'POST', {
      title: 'Weekly patches',
      startsAt: new Date(first).toISOString(),
      endsAt: new Date(first + HOUR).toISOString(),
      recurrence: 'FREQ=WEEKLY',
    });
    expect(sentTitles()).toEqual(['Maintenance scheduled: Weekly patches']);
  });

  it('notices a start or end late without notifying', async () => {
    const { req, m } = await setup();
    const now = Date.now();
    const w: Maintenance = await (
      await req('/admin/maintenance', 'POST', {
        title: 'Missed',
        startsAt: new Date(now + MIN).toISOString(),
        endsAt: new Date(now + 2 * MIN).toISOString(),
        notify: false,
      })
    ).json();
    await m.tick(now + HOUR);
    expect(m.get(w.id, now + HOUR).status).toBe('completed');
    expect(h!.sent).toEqual([]);
  });

  it('never runs a transition twice, even with two leaders on one database', async () => {
    const { req, m } = await setup();
    const other = new MaintenanceService(h!.runtime.db, h!.runtime.monitors, null);
    const now = Date.now();
    const w: Maintenance = await (
      await req('/admin/maintenance', 'POST', {
        title: 'Twice',
        startsAt: new Date(now + MIN).toISOString(),
        endsAt: new Date(now + HOUR).toISOString(),
        notify: false,
      })
    ).json();
    await Promise.all([m.tick(now + 2 * MIN), other.tick(now + 2 * MIN)]);
    await Promise.all([m.tick(now + HOUR + MIN), other.tick(now + HOUR + MIN)]);
    await m.reload(now + HOUR + MIN);
    expect(m.get(w.id, now + HOUR + MIN).updates.map((u) => u.status)).toEqual(['completed', 'in_progress']);
    expect(sentTitles()).toEqual(['Maintenance started: Twice', 'Maintenance completed: Twice']);
  });
});

describe('maintenance scope', () => {
  it('drops a window whose only service is deleted instead of widening it to every service', async () => {
    const { req, m } = await setup();
    const now = Date.now();
    await req('/admin/monitors', 'POST', {
      group: 'Legacy',
      spec: { id: 'legacy', name: 'Legacy', type: 'icmp', host: 'h' },
    });
    const window = async (title: string, services: string[]) =>
      (
        (await (
          await req('/admin/maintenance', 'POST', {
            title,
            startsAt: new Date(now - MIN).toISOString(),
            endsAt: new Date(now + HOUR).toISOString(),
            recurrence: 'FREQ=WEEKLY',
            services,
            notify: false,
          })
        ).json()) as Maintenance
      ).id;
    const alone = await window('Legacy only', ['legacy']);
    const shared = await window('Legacy and API', ['legacy', 'api']);
    expect(m.isActive('web')).toBe(false);

    // Deleted in the UI.
    expect((await req('/admin/monitors/legacy', 'DELETE')).status).toBe(204);
    expect(m.isActive('web')).toBe(false);
    expect(m.list().map((w) => w.id)).toEqual([shared]);
    expect(m.get(shared).services.map((s) => s.id)).toEqual(['api']);
    expect((await req(`/maintenance/${alone}`)).status).toBe(404);

    // Dropped from status.yaml: the window keeps it while its history is kept, so it can come back.
    const { parseConfig } = await import('../src/config/load.ts');
    await h!.runtime.applyConfig(parseConfig(BASE_CONFIG.replace(/      - \{ id: api.*\n/, ''), {}));
    expect(m.isActive('web')).toBe(false);
    expect(m.get(shared).services).toEqual([{ id: 'api', name: 'API' }]);
    // The purge after retention.rawDays deletes the window with that history.
    await h!.runtime.start();
    await h!.runtime.scheduler.housekeeping(Date.now() + 29 * 86_400_000);
    expect(m.list().map((w) => w.id)).toEqual([shared]);
    await h!.runtime.scheduler.housekeeping(Date.now() + 31 * 86_400_000);
    expect(m.isActive('web')).toBe(false);
    expect(m.list()).toEqual([]);
    expect((await req(`/maintenance/${shared}`)).status).toBe(404);
  });
});

describe('recurring window lookups', () => {
  it('expands a rule once for many lookups instead of walking it from its start every time', async () => {
    const { req, m } = await setup();
    const now = Date.now();
    const first = now - 400 * 24 * HOUR;
    for (const recurrence of ['FREQ=DAILY', 'FREQ=DAILY;COUNT=3'])
      await req('/admin/maintenance', 'POST', {
        title: recurrence,
        startsAt: new Date(first).toISOString(),
        endsAt: new Date(first + 30 * MIN).toISOString(),
        recurrence,
        notify: false,
      });
    const { RRule } = rrulePkg;
    const walks = (['after', 'before', 'between'] as const).map((name) => vi.spyOn(RRule.prototype, name));
    try {
      // Checks, overview rows and the service trace each look at the windows.
      for (let i = 0; i < 2_000; i++) m.isActive('web', now + i * 30_000);
      expect((await req('/overview')).status).toBe(200);
      expect((await req('/services/web?days=7')).status).toBe(200);
      await m.tick(now);
      expect(walks.reduce((n, s) => n + s.mock.calls.length, 0)).toBeLessThan(8);
    } finally {
      for (const s of walks) s.mockRestore();
    }
  });

  it('keeps the occurrences around now while traces look back two months', async () => {
    h = await harness(`${BASE_CONFIG}retention: { rawDays: 90 }\n`);
    const cookie = await h.login();
    const now = Date.now();
    const first = now - 400 * 24 * HOUR;
    await h.request('/api/v1/admin/maintenance', {
      method: 'POST',
      cookie,
      json: {
        title: 'Hourly',
        startsAt: new Date(first).toISOString(),
        endsAt: new Date(first + 10 * MIN).toISOString(),
        recurrence: 'FREQ=HOURLY',
        notify: false,
      },
    });
    const to = new Date(now - 60 * 24 * HOUR).toISOString().slice(0, 10);
    const { RRule } = rrulePkg;
    const walks = (['after', 'before', 'between'] as const).map((name) => vi.spyOn(RRule.prototype, name));
    try {
      for (let i = 0; i < 5; i++) {
        expect((await h.request(`/api/v1/services/web?days=1&to=${to}`)).status).toBe(200);
        expect((await h.request('/api/v1/overview')).status).toBe(200);
      }
      expect(walks.reduce((n, s) => n + s.mock.calls.length, 0)).toBeLessThan(4);
    } finally {
      for (const s of walks) s.mockRestore();
    }
  });
});

describe('recurring windows in the site time zone', () => {
  it('keeps the local start time across daylight saving time', async () => {
    h = await harness(BASE_CONFIG.replace('timezone: UTC', 'timezone: Europe/Berlin'));
    const cookie = await h.login();
    const first = Date.UTC(2026, 0, 4, 1, 0); // Sunday 4 January, 02:00 in Berlin
    const w: Maintenance = await (
      await h.request('/api/v1/admin/maintenance', {
        method: 'POST',
        cookie,
        json: {
          title: 'Weekly',
          startsAt: new Date(first).toISOString(),
          endsAt: new Date(first + 30 * MIN).toISOString(),
          recurrence: 'FREQ=WEEKLY',
          notify: false,
        },
      })
    ).json();
    // Sunday 5 July, 02:00 summer time.
    expect(h.runtime.maintenance.get(w.id, Date.UTC(2026, 6, 1)).nextStartsAt).toBe(
      Date.UTC(2026, 6, 5, 0, 0),
    );
  });
});

describe('stored recurrence rules', () => {
  it('ignores a stored rule that cannot run instead of failing or stalling every request', async () => {
    const { req, m } = await setup();
    const now = Date.now();
    const row = (id: string, recurrence: string) => ({
      id,
      title: id,
      description: null,
      starts_at: now - 86_400_000,
      ends_at: now - 86_400_000 + 30 * MIN,
      recurrence,
      created_at: now,
      created_by: null,
      status: 'scheduled',
      started_at: null,
      completed_at: null,
    });
    // Lands on every 24th hour from its start, never at a BYHOUR three hours later: rrule would never return.
    const stuck = `FREQ=HOURLY;INTERVAL=24;BYHOUR=${(new Date(now - 86_400_000).getUTCHours() + 3) % 24}`;
    await h!.runtime.db.kysely
      .insertInto('maintenances')
      .values([row('typo', 'FREQ=WEEKLY;BYDAY=SO'), row('busy', 'FREQ=SECONDLY'), row('stuck', stuck)])
      .execute();
    await m.reload(now);
    expect(m.list(now).map((w) => [w.id, w.status, w.nextStartsAt])).toEqual([
      ['typo', 'completed', null],
      ['busy', 'completed', null],
      ['stuck', 'completed', null],
    ]);
    expect(m.isActive('web', now)).toBe(false);
    expect((await req('/overview')).status).toBe(200);
  });
});

describe('maintenance migration', () => {
  it('sets the status of one-off windows from their times', async () => {
    const db = openDb('sqlite::memory:');
    await migrateTo(db.kysely, '0006_incident_components');
    const now = Date.now();
    const row = (id: string, start: number, end: number, recurrence: string | null = null) => ({
      id,
      title: id,
      description: null,
      starts_at: start,
      ends_at: end,
      recurrence,
      created_at: now,
      created_by: null,
    });
    await (db.kysely as Kysely<any>)
      .insertInto('maintenances')
      .values([
        row('past', now - 2 * HOUR, now - HOUR),
        row('now', now - HOUR, now + HOUR),
        row('later', now + HOUR, now + 2 * HOUR),
        row('weekly', now - 30 * 86_400_000, now - 30 * 86_400_000 + HOUR, 'FREQ=WEEKLY'),
      ])
      .execute();
    await migrate(db.kysely);
    const rows = await db.kysely
      .selectFrom('maintenances')
      .select(['id', 'status', 'completed_at'])
      .orderBy('id')
      .execute();
    expect(rows).toEqual([
      { id: 'later', status: 'scheduled', completed_at: null },
      { id: 'now', status: 'in_progress', completed_at: null },
      { id: 'past', status: 'completed', completed_at: now - HOUR },
      { id: 'weekly', status: 'scheduled', completed_at: null },
    ]);
    await db.close();
  });
});
