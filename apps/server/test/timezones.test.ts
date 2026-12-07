import {
  type Maintenance,
  type Overview,
  type ServiceDetail,
  addDays,
  dayKey,
  zonedToInstant,
} from '@heartline/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { BASE_CONFIG, type Harness, harness } from './helpers.ts';

/**
 * The rest of the suite runs its site in UTC, where a local day and a UTC day are the same. Here the site
 * is far east of UTC (where most of a local day is another UTC day) or observes daylight saving time.
 */
const HOUR = 3_600_000;
const AUCKLAND = 'Pacific/Auckland';

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const inZone = async (timeZone: string) => {
  h = await harness(BASE_CONFIG.replace('timezone: UTC', `timezone: ${timeZone}`));
};

const get = async <T>(path: string): Promise<T> => {
  const res = await h!.request(path);
  expect([path, res.status]).toEqual([path, 200]);
  return res.json();
};

const record = (status: 'up' | 'down', at: number, latencyMs: number | null = 100) =>
  h!.runtime.engine.record(
    h!.runtime.monitors.require('web'),
    { status, latencyMs, message: status === 'up' ? 'ok' : 'HTTP 502' },
    at,
  );

/** The instant of a wall-clock time, `YYYY-MM-DDTHH:MM` in `timeZone`. */
const local = (wall: string, timeZone: string) => zonedToInstant(Date.parse(`${wall}:00Z`), timeZone);

describe('a site far east of UTC', () => {
  it('counts checks on their local day and bounds ranges by local days', async () => {
    await inZone(AUCKLAND);
    // Saturday 31 January, 00:30 in Auckland (UTC+13): still the 30th in UTC.
    const t = Date.parse('2026-01-30T11:30:00Z');
    await record('up', t - 2 * HOUR, 100);
    await record('down', t, null);
    await record('up', t + HOUR, 300);
    await h!.runtime.engine.refreshPercentiles(['2026-01-30', '2026-01-31']);

    const overview = await get<Overview>('/api/v1/overview?days=2&to=2026-01-31');
    const web = overview.groups.flatMap((g) => g.services).find((s) => s.id === 'web');
    expect(web?.bars.map((b) => [b.day, b.checks, b.p95LatencyMs])).toEqual([
      ['2026-01-30', 1, 100],
      ['2026-01-31', 2, 300],
    ]);

    const detail = await get<ServiceDetail>('/api/v1/services/web?days=3&to=2026-01-31');
    expect(detail.bars.map((b) => b.day)).toEqual(['2026-01-29', '2026-01-30', '2026-01-31']);
    expect(detail.rangeStart).toBe(Date.parse('2026-01-28T11:00:00Z'));
    expect(detail.rangeEnd).toBe(Date.parse('2026-01-31T11:00:00Z') - 1);

    const csv = await (await h!.request('/api/v1/services/web/report.csv?days=2&to=2026-01-31')).text();
    // day, checks, up, degraded, down
    expect(
      csv
        .trim()
        .split('\n')
        .slice(1)
        .map((l) => l.split(',').filter((_, i) => i === 1 || (i >= 4 && i <= 7))),
    ).toEqual([
      ['2026-01-30', '1', '1', '0', '0'],
      ['2026-01-31', '2', '1', '0', '1'],
    ]);
  });

  it('puts each daily latency point inside its local day', async () => {
    await inZone(AUCKLAND);
    // Beyond the raw retention, the latency chart has one point per day.
    const detail = await get<ServiceDetail>('/api/v1/services/web?days=3&to=2026-01-31');
    expect(detail.seriesBucketMs).toBe(86_400_000);
    expect(detail.series.map((p) => dayKey(p.at, AUCKLAND))).toEqual(detail.bars.map((b) => b.day));
    // The chart spans the whole days of the bars; no point falls off its right edge.
    const end = detail.rangeStart + detail.bars.length * 86_400_000;
    expect(detail.series.every((p) => p.at > detail.rangeStart && p.at < end)).toBe(true);
  });

  it('repeats a weekly window on its local weekday and time', async () => {
    await inZone(AUCKLAND);
    // Monday 5 January, 01:00 in Auckland: a Sunday in UTC.
    const first = local('2026-01-05T01:00', AUCKLAND);
    const w: Maintenance = await (
      await h!.request('/api/v1/admin/maintenance', {
        method: 'POST',
        cookie: await h!.login(),
        json: {
          title: 'Weekly',
          startsAt: new Date(first).toISOString(),
          endsAt: new Date(first + HOUR).toISOString(),
          recurrence: 'FREQ=WEEKLY;BYDAY=MO',
          notify: false,
        },
      })
    ).json();
    // Monday 6 July, 01:00 in winter time (UTC+12).
    expect(h!.runtime.maintenance.get(w.id, Date.parse('2026-07-01T00:00:00Z')).nextStartsAt).toBe(
      Date.parse('2026-07-05T13:00:00Z'),
    );
  });
});

describe('days on which daylight saving time changes', () => {
  it.each([
    // Clocks go back from 03:00 to 02:00.
    [AUCKLAND, '2026-04-05', 25],
    // Clocks go forward from 02:00 to 03:00.
    ['Europe/Berlin', '2026-03-29', 23],
    // Clocks go back from 02:00 to 01:00.
    ['America/Los_Angeles', '2026-11-01', 25],
  ])('are as long as on the clock in %s (%s, %i hours)', async (timeZone, day, hours) => {
    await inZone(timeZone);
    const first = await get<ServiceDetail>(`/api/v1/services/web?days=1&to=${day}`);
    const { rangeStart, rangeEnd } = first;
    expect(rangeEnd + 1 - rangeStart).toBe(hours * HOUR);
    expect([dayKey(rangeStart - 1, timeZone), dayKey(rangeStart, timeZone)]).toEqual([addDays(day, -1), day]);

    // The first and last moments of the day count on it, the next moment on the day after.
    await record('up', rangeStart);
    await record('up', rangeEnd);
    await record('down', rangeEnd + 1, null);
    const detail = await get<ServiceDetail>(`/api/v1/services/web?days=2&to=${addDays(day, 1)}`);
    expect(detail.bars.map((b) => [b.day, b.checks, b.state])).toEqual([
      [day, 2, 'operational'],
      [addDays(day, 1), 1, 'down'],
    ]);
    expect(detail.seriesBucketMs).toBe(86_400_000);
    expect(detail.series.map((p) => dayKey(p.at, timeZone))).toEqual([day, addDays(day, 1)]);
  });

  it('keep failures in a recurring window marked as maintenance in the trace', async () => {
    const timeZone = 'Europe/Berlin';
    await inZone(timeZone);
    const now = Date.now();
    const today = dayKey(now, timeZone);
    // Every day from 02:00 to 03:00 in Berlin, from a week ago; the occurrence the day before yesterday
    // ran less than three days ago, whatever the time now.
    const first = local(`${addDays(today, -7)}T02:00`, timeZone);
    const res = await h!.request('/api/v1/admin/maintenance', {
      method: 'POST',
      cookie: await h!.login(),
      json: {
        title: 'Nightly',
        startsAt: new Date(first).toISOString(),
        endsAt: new Date(first + HOUR).toISOString(),
        recurrence: 'FREQ=DAILY',
        services: ['web'],
        notify: false,
      },
    });
    expect(res.status).toBe(201);
    const ran = local(`${addDays(today, -2)}T02:00`, timeZone);
    await record('down', ran + HOUR / 2, null);
    await record('down', ran + 2 * HOUR, null);
    await h!.runtime.maintenance.tick(now);
    const trace = await get<ServiceDetail>('/api/v1/services/web?days=3');
    expect(trace.seriesBucketMs).toBeLessThan(HOUR);
    expect(trace.series.map((p) => p.state)).toEqual(['maintenance', 'down']);
  });
});
