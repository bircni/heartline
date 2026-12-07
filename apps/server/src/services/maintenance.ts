import type { Maintenance, MaintenanceStatus, MaintenanceUpdateDto, ServiceRef } from '@heartline/shared';
import { offsetMs, zonedToInstant } from '@heartline/shared';
import type {
  maintenanceCreateSchema,
  maintenanceUpdateCreateSchema,
  maintenanceUpdateSchema,
} from '@heartline/shared';
// rrule is CommonJS: Node exposes it only as a default export.
// oxlint-disable-next-line import/default
import rrulePkg from 'rrule';
import type { z } from 'zod';
import type { Db } from '../db/index.ts';
import type { NotifierService } from '../notify/index.ts';
import { newId } from '../util/ids.ts';
import { log } from '../util/log.ts';
import { type AuditService, SYSTEM } from './audit.ts';
import type { MonitorService } from './monitors.ts';
import { ConflictError, NotFoundError, ValidationError } from './monitors.ts';

const { RRule, Weekday } = rrulePkg;
type Rule = InstanceType<typeof RRule>;

/** A start or end noticed this much later (e.g. after downtime) is recorded without notifying. */
const LATE_MS = 15 * 60_000;

export type MaintenanceEventKind = 'scheduled' | 'reminder' | 'started' | 'completed' | 'update';

export interface MaintenanceEvent {
  kind: MaintenanceEventKind;
  maintenance: Maintenance;
  /** The occurrence it is about (its start); the window's start for one-off windows. */
  occurrence: number;
  /** The update text, for `update`; otherwise a standard sentence. */
  message: string;
  at: number;
}

interface Window {
  id: string;
  title: string;
  description: string | null;
  startsAt: number;
  endsAt: number;
  recurrence: string | null;
  services: string[];
  status: MaintenanceStatus;
  startedAt: number | null;
  completedAt: number | null;
  /** The occurrences of a recurring window; null for one-off windows and for stored rules that cannot run. */
  schedule: Schedule | null;
  createdAt: number;
}

/** Rules repeating more often than hourly would make lookups walk through thousands of occurrences. */
const FREQUENCIES = new Set<number>([RRule.YEARLY, RRule.MONTHLY, RRule.WEEKLY, RRule.DAILY, RRule.HOURLY]);

/** Values the numeric RRULE parts can take (RFC 5545). */
const RANGES: Record<string, [number, number]> = {
  count: [1, Infinity],
  interval: [1, Infinity],
  bymonth: [1, 12],
  byhour: [0, 23],
  byminute: [0, 59],
  bysecond: [0, 59],
  byeaster: [-366, 366],
  bysetpos: [-366, 366],
  bymonthday: [-31, 31],
  byyearday: [-366, 366],
  byweekno: [-53, 53],
};
/** Parts that count from either end, so 0 is no position. */
const NONZERO = new Set(['bysetpos', 'bymonthday', 'byyearday', 'byweekno']);

/** A rule without an occurrence this soon after its start never has one, as far as anyone cares. */
const FIRST_WITHIN_MS = 10 * 366 * 86_400_000;

const invalid = (why: string) => new ValidationError(`invalid recurrence: ${why}`);

const DAY_MS = 86_400_000;
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/**
 * rrule stops only at a date it produces, or in the year 9999: it walks a rule that never produces one up
 * to there, for seconds or, hour by hour, for minutes, and never returns for an HOURLY rule whose INTERVAL
 * misses every BYHOUR. So the days a rule allows are looked up year by year, which takes milliseconds, and
 * one of the periods it visits must have enough of them within ten years.
 */
function checkReachable(rule: Rule): void {
  const o = rule.options;
  const k = o.interval;
  const startHour = o.dtstart.getUTCHours();
  // The hours an HOURLY rule stops at; the others start each day at the start's hour.
  const hours = o.freq === RRule.HOURLY ? (o.byhour ?? HOURS) : [startHour];
  if (!hours.some((h) => (h - startHour) % gcd(k, 24) === 0))
    throw invalid(
      `INTERVAL=${k} from a start at ${startHour}:00 never lands on a BYHOUR; change one of them`,
    );
  // BYSETPOS picks the n-th time of a period; rrule finds one for every position counted from the end.
  const times = o.freq === RRule.HOURLY ? 1 : o.byhour.length * o.byminute.length * o.bysecond.length;
  const pos = o.bysetpos?.length && o.bysetpos.every((p) => p > 0) ? Math.min(...o.bysetpos) : 1;
  const need = Math.ceil(pos / times); // days in one period
  if (need > 1 && o.freq >= RRule.DAILY)
    throw invalid(
      `BYSETPOS=${pos} is out of reach: each ${o.freq === RRule.DAILY ? 'day' : 'hour'} has ${times} time${times > 1 ? 's' : ''}`,
    );
  // The rule visits every INTERVAL-th period from the start's. Days count from Thursday 1 January 1970.
  const period = (d: number) => {
    const date = new Date(d * DAY_MS);
    if (o.freq === RRule.YEARLY) return date.getUTCFullYear();
    if (o.freq === RRule.MONTHLY) return date.getUTCFullYear() * 12 + date.getUTCMonth();
    if (o.freq === RRule.WEEKLY) return Math.floor((d + 3 - o.wkst) / 7);
    return d;
  };
  const day0 = Math.floor(o.dtstart.getTime() / DAY_MS);
  const hour0 = day0 * 24 + startHour;
  const reached = (d: number) =>
    o.freq === RRule.HOURLY
      ? hours.some((h) => d * 24 + h >= hour0 && (d * 24 + h - hour0) % k === 0)
      : (period(d) - period(day0)) % k === 0;
  const nth = (o.bynweekday ?? []).map(([day, n]) => new Weekday(day as number, n));
  const days = new RRule(
    {
      freq: RRule.YEARLY,
      dtstart: new Date(day0 * DAY_MS),
      wkst: o.wkst,
      // In a monthly rule, 2MO is the second Monday of each month.
      bymonth: o.bymonth ?? (nth.length && o.freq === RRule.MONTHLY ? MONTHS : null),
      byweekno: o.byweekno,
      byyearday: o.byyearday,
      bymonthday: [...o.bymonthday, ...o.bynmonthday],
      // All days rather than none, which would make rrule fill in the start's month and day.
      byweekday: o.byweekday || nth.length ? [...(o.byweekday ?? []), ...nth] : WEEKDAYS,
      byeaster: o.byeaster,
      byhour: 0,
      byminute: 0,
      bysecond: 0,
    },
    true,
  );
  let last = NaN;
  let count = 0;
  days.between(days.options.dtstart, new Date(o.dtstart.getTime() + FIRST_WITHIN_MS), true, (date) => {
    const d = date.getTime() / DAY_MS;
    if (!reached(d)) return true;
    count = period(d) === last ? count + 1 : 1;
    last = period(d);
    return count < need;
  });
  if (count < need) throw invalid('it has no occurrence within ten years of the start');
}

/** The wall-clock time of an instant in the zone, written as if it were UTC. */
function wallClock(at: number, timeZone: string): number {
  return at + offsetMs(at, timeZone);
}

/**
 * Parses a window's RRULE. It runs on the wall clock of `timeZone`, so a window keeps its local time across
 * daylight saving time and BYDAY means the local day: DTSTART is the start's local time written as UTC, and
 * each result is local time to turn back into an instant. Rules that cannot run throw a ValidationError:
 * unknown or out-of-range parts, more than 24 starts a day, or no occurrence within ten years.
 */
export function parseRecurrence(startsAt: number, recurrence: string, timeZone = 'UTC'): Rule {
  let options: ReturnType<typeof RRule.parseString>;
  try {
    options = RRule.parseString(recurrence.replace(/^RRULE:/i, ''));
  } catch (error) {
    throw invalid(error instanceof TypeError ? 'it has an unknown value' : (error as Error).message);
  }
  if ('dtstart' in options || 'tzid' in options)
    throw invalid("leave out DTSTART and TZID: the window's start and the site's time zone are used");
  for (const [key, value] of Object.entries(options)) {
    const range = RANGES[key];
    const ok = (v: unknown) =>
      v !== undefined &&
      (!range ||
        (Number.isInteger(v) &&
          (v as number) >= range[0] &&
          (v as number) <= range[1] &&
          (v !== 0 || !NONZERO.has(key))));
    if (!(Array.isArray(value) ? value : [value]).every(ok))
      throw invalid(`${key === 'byweekday' ? 'BYDAY' : key.toUpperCase()} has an invalid value`);
  }
  // Stepping whole hours, MINUTELY and SECONDLY rules are HOURLY ones.
  const perHour = options.freq === RRule.MINUTELY ? 60 : options.freq === RRule.SECONDLY ? 3600 : 0;
  if (perHour && (options.interval ?? 1) % perHour === 0)
    options = { ...options, freq: RRule.HOURLY, interval: (options.interval as number) / perHour };
  if (options.freq === undefined) throw invalid('FREQ is missing');
  // At most 24 starts a day: an hourly rule starts once an hour, a slower one at up to 24 times of day.
  const times = (part: number | number[] | null | undefined) => Math.max(1, [part ?? []].flat().length);
  const perDay =
    (options.freq === RRule.HOURLY ? 24 : times(options.byhour)) *
    times(options.byminute) *
    times(options.bysecond);
  if (!FREQUENCIES.has(options.freq) || perDay > 24)
    throw invalid(
      'it can start at most 24 times a day: use FREQ=HOURLY with at most one BYMINUTE and BYSECOND, or DAILY, WEEKLY, MONTHLY or YEARLY with at most 24 combinations of BYHOUR, BYMINUTE and BYSECOND',
    );
  // Whole seconds, like a DTSTART line.
  const dtstart = Math.floor(wallClock(startsAt, timeZone) / 1000) * 1000;
  let rule: Rule;
  try {
    // No cache: the rule lives as long as the window, and rrule keeps and scans every lookup it ever made.
    rule = new RRule({ ...options, dtstart: new Date(dtstart) }, true);
  } catch (error) {
    throw invalid((error as Error).message);
  }
  checkReachable(rule);
  const first = rule.between(new Date(dtstart), new Date(dtstart + FIRST_WITHIN_MS), true, (_, n) => n < 1);
  if (!first.length) throw invalid('it has no occurrence within ten years of the start');
  return rule;
}

/** Index of the first of the sorted `starts` after `at`, or at it with `inclusive`. */
function search(starts: number[], at: number, inclusive: boolean): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const s = starts[mid] as number;
    if (s < at || (s === at && !inclusive)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** How far beyond the lookups a schedule expands its rule, so the next lookups find it ready. */
const PAD_MS = 32 * 86_400_000;
/** The longest range a schedule keeps expanded, e.g. from a trace a few months back to now. */
const KEEP_MS = 400 * 86_400_000;

/**
 * The occurrences of a recurring window. rrule walks from DTSTART on every call, which gets slower the older
 * the window is, so the starts are expanded once for a range around the lookups and searched from there.
 */
export class Schedule {
  readonly length: number;
  #rule: Rule;
  #timeZone: string;
  #from = Infinity;
  #to = -Infinity;
  #starts: number[] = [];
  /** The first start after `#to` (null: none for years); undefined until a lookup needs it. */
  #later: number | null | undefined;

  /** Throws a ValidationError for a rule that cannot run. */
  constructor(startsAt: number, endsAt: number, recurrence: string, timeZone = 'UTC') {
    this.#rule = parseRecurrence(startsAt, recurrence, timeZone);
    this.#timeZone = timeZone;
    this.length = endsAt - startsAt;
  }

  /**
   * Sorted starts of the occurrences from a day before `from` to a day after `to`, or of the first `limit`.
   * Local times skipped by daylight saving time land an hour later, so a start can move past the next one.
   */
  #expand(from: number, to: number, limit = Infinity): number[] {
    const tz = this.#timeZone;
    return this.#rule
      .between(
        new Date(wallClock(from, tz) - 86_400_000),
        new Date(wallClock(to, tz) + 86_400_000),
        true,
        (_, n) => n < limit,
      )
      .map((d) => zonedToInstant(d.getTime(), tz))
      .toSorted((a, b) => a - b)
      .filter((s, i, all) => s !== all[i - 1]);
  }

  #cover(from: number, to: number): void {
    if (from >= this.#from && to <= this.#to) return;
    // Lookups alternate between now and a trace's range, so the range only grows, unless too far.
    const keep = Math.max(to + PAD_MS, this.#to) - Math.min(from - PAD_MS, this.#from) <= KEEP_MS;
    this.#from = keep ? Math.min(from - PAD_MS, this.#from) : from - PAD_MS;
    this.#to = keep ? Math.max(to + PAD_MS, this.#to) : to + PAD_MS;
    this.#starts = this.#expand(this.#from, this.#to).filter((s) => s >= this.#from && s <= this.#to);
    this.#later = undefined;
  }

  #span(start: number | null | undefined): { start: number; end: number } | null {
    return start === null || start === undefined ? null : { start, end: start + this.length };
  }

  /** The occurrence active at `at`, or the next one after it. */
  occurrence(at: number): { start: number; end: number } | null {
    this.#cover(at - this.length, at);
    const i = search(this.#starts, at - this.length, true);
    if (i < this.#starts.length) return this.#span(this.#starts[i]);
    // At most 24 occurrences a day, so fifty reach past the day before `#to` that they start from.
    if (this.#later === undefined)
      this.#later = this.#expand(this.#to, this.#to + FIRST_WITHIN_MS, 50).find((s) => s > this.#to) ?? null;
    return this.#span(this.#later);
  }

  /** The latest occurrence that started at or before `at`, looking back about a month past its length. */
  lastStarted(at: number): { start: number; end: number } | null {
    this.#cover(at - this.length - PAD_MS, at);
    return this.#span(this.#starts[search(this.#starts, at, false) - 1]);
  }

  /** Starts of the occurrences that overlap `from` to `to`. */
  starts(from: number, to: number): number[] {
    this.#cover(from - this.length, to);
    return this.#starts.slice(
      search(this.#starts, from - this.length, false),
      search(this.#starts, to, false),
    );
  }
}

/** The occurrence active at `at`, or the next one after it. */
export function occurrence(
  w: Pick<Window, 'startsAt' | 'endsAt' | 'recurrence' | 'schedule'>,
  at: number,
): { start: number; end: number } | null {
  if (!w.recurrence) return w.endsAt > at ? { start: w.startsAt, end: w.endsAt } : null;
  return w.schedule?.occurrence(at) ?? null;
}

/** The latest occurrence that started at or before `at`. */
function lastStarted(w: Window, at: number): { start: number; end: number } | null {
  if (!w.recurrence) return w.startsAt <= at ? { start: w.startsAt, end: w.endsAt } : null;
  return w.schedule?.lastStarted(at) ?? null;
}

/** When a one-off window covered its services: a start or end posted by hand wins over the plan. */
function oneOffSpan(w: Window): { start: number; end: number } {
  if (w.status === 'scheduled') return { start: w.startsAt, end: w.endsAt };
  const start = Math.min(w.startsAt, w.startedAt ?? w.startsAt);
  if (w.status === 'completed') return { start, end: w.completedAt ?? w.endsAt };
  return { start, end: Infinity };
}

/** Whether `at` falls in one of the sorted, non-overlapping `[start, end)` spans. */
export function covers(spans: [number, number][], at: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = spans[mid] as [number, number];
    if (at < start) hi = mid - 1;
    else if (at >= end) lo = mid + 1;
    else return true;
  }
  return false;
}

const SENTENCE: Record<Exclude<MaintenanceEventKind, 'update'>, string> = {
  scheduled: 'Maintenance is scheduled.',
  reminder: 'Maintenance starts soon.',
  started: 'Maintenance is in progress.',
  completed: 'Maintenance is completed.',
};

export class MaintenanceService {
  #db: Db;
  #monitors: MonitorService;
  #notifier: NotifierService | null;
  #windows: Window[] = [];
  #updates: (MaintenanceUpdateDto & { maintenanceId: string })[] = [];
  #occurrences = new Map<string, { startedAt: number | null; completedAt: number | null }>();
  /** Schedules by times, rule and zone, kept across reloads; null for a rule that cannot run. */
  #schedules = new Map<string, Schedule | null>();
  /** The site's time zone: recurring windows repeat at the same local time. */
  timeZone = 'UTC';
  /** Lead time of the reminder; 0 sends none. */
  reminderBeforeMs = 3_600_000;
  /** Whether the ops channels hear about maintenance. */
  notifyChannels = true;
  /** Records automatic transitions in the audit log. */
  audit: AuditService | null = null;
  /** Further listeners (subscriber e-mails). Failures are logged, never thrown. */
  readonly listeners: ((e: MaintenanceEvent) => Promise<void>)[] = [];

  constructor(db: Db, monitors: MonitorService, notifier: NotifierService | null = null) {
    this.#db = db;
    this.#monitors = monitors;
    this.#notifier = notifier;
  }

  #reloadStarted = 0;
  #reloadApplied = 0;

  async reload(now = Date.now()): Promise<void> {
    // A slow reload must not overwrite the result of one that started after it (e.g. right after an update).
    const seq = ++this.#reloadStarted;
    const db = this.#db.kysely;
    const [rows, links, updates, occurrences] = await Promise.all([
      db.selectFrom('maintenances').selectAll().orderBy('starts_at').execute(),
      db.selectFrom('maintenance_services').selectAll().execute(),
      db.selectFrom('maintenance_updates').selectAll().orderBy('created_at', 'desc').execute(),
      db
        .selectFrom('maintenance_occurrences')
        .selectAll()
        .where('occurrence_start', '>=', now - 60 * 86_400_000)
        .execute(),
    ]);
    if (seq < this.#reloadApplied) return;
    this.#reloadApplied = seq;
    const schedules = new Map<string, Schedule | null>();
    this.#windows = rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      startsAt: r.starts_at,
      endsAt: r.ends_at,
      recurrence: r.recurrence,
      services: links.filter((l) => l.maintenance_id === r.id).map((l) => l.monitor_id),
      status: r.status as MaintenanceStatus,
      startedAt: r.started_at,
      completedAt: r.completed_at,
      schedule: r.recurrence
        ? this.#schedule(r.id, r.title, r.starts_at, r.ends_at, r.recurrence, schedules)
        : null,
      createdAt: r.created_at,
    }));
    this.#schedules = schedules;
    this.#updates = updates.map((u) => ({
      id: u.id,
      maintenanceId: u.maintenance_id,
      status: u.status as MaintenanceStatus,
      message: u.message,
      createdAt: u.created_at,
      author: u.author,
    }));
    this.#occurrences = new Map(
      occurrences.map((o) => [
        `${o.maintenance_id}:${o.occurrence_start}`,
        { startedAt: o.started_at, completedAt: o.completed_at },
      ]),
    );
  }

  #schedule(
    id: string,
    title: string,
    startsAt: number,
    endsAt: number,
    recurrence: string,
    keep: Map<string, Schedule | null>,
  ): Schedule | null {
    const key = `${this.timeZone} ${startsAt} ${endsAt} ${recurrence}`;
    let schedule = this.#schedules.get(key);
    if (schedule === undefined) {
      try {
        schedule = new Schedule(startsAt, endsAt, recurrence, this.timeZone);
      } catch (error) {
        // Saved before rules were checked: running it could fail or stall every request.
        log.warn('ignoring a maintenance window whose recurrence cannot run; edit or delete it', {
          maintenance: id,
          title,
          error: (error as Error).message,
        });
        schedule = null;
      }
    }
    keep.set(key, schedule);
    return schedule;
  }

  /** Whether `at` is within a window covering the service. */
  isActive(monitorId: string, at = Date.now()): boolean {
    return this.#windows.some((w) => {
      if (w.services.length && !w.services.includes(monitorId)) return false;
      return this.#activeAt(w, at);
    });
  }

  /**
   * When the windows covering the service ran, or are planned to run, between `from` and `to`, as sorted,
   * merged `[start, end)` spans. Checks are matched against these, as maintenance is not stored per check.
   */
  spans(monitorId: string, from: number, to: number): [number, number][] {
    const all: [number, number][] = [];
    for (const w of this.#windows) {
      if (w.services.length && !w.services.includes(monitorId)) continue;
      if (w.schedule) {
        const { length } = w.schedule;
        for (const start of w.schedule.starts(from, to)) all.push([start, start + length]);
      } else if (!w.recurrence) {
        const s = oneOffSpan(w);
        if (s.start <= to && s.end > from) all.push([s.start, s.end]);
      }
    }
    all.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [start, end] of all) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return merged;
  }

  #activeAt(w: Window, at: number): boolean {
    if (!w.recurrence) {
      // A one-off window can start early or end early by hand; until the leader records the start, the
      // schedule decides, so a lagging replica still shows it.
      if (w.status === 'in_progress' || w.status === 'verifying')
        return at < w.endsAt || w.completedAt === null;
      return w.status === 'scheduled' && w.startsAt <= at && at < w.endsAt;
    }
    const occ = occurrence(w, at);
    return occ !== null && occ.start <= at && at < occ.end;
  }

  #dto(w: Window, now: number): Maintenance {
    const occ = occurrence(w, now);
    const services: ServiceRef[] = w.services.map((id) => ({ id, name: this.#monitors.name(id) }));
    const active = this.#activeAt(w, now);
    let status = w.status;
    let startedAt = w.startedAt;
    let completedAt = w.completedAt;
    if (w.recurrence) {
      const o = occ ? this.#occurrences.get(`${w.id}:${occ.start}`) : undefined;
      status = !occ ? 'completed' : active ? 'in_progress' : 'scheduled';
      startedAt = o?.startedAt ?? (active && occ ? occ.start : null);
      completedAt = null;
    } else if (active && status === 'scheduled') {
      status = 'in_progress';
      startedAt = w.startsAt;
    }
    return {
      id: w.id,
      title: w.title,
      description: w.description,
      startsAt: w.startsAt,
      endsAt: w.endsAt,
      recurrence: w.recurrence,
      nextStartsAt: occ?.start ?? null,
      nextEndsAt: occ?.end ?? null,
      active,
      status,
      startedAt,
      completedAt,
      updates: this.#updates
        .filter((u) => u.maintenanceId === w.id)
        .slice(0, w.recurrence ? 10 : undefined)
        .map(({ maintenanceId: _m, ...u }) => u),
      services,
      createdAt: w.createdAt,
    };
  }

  /** Every window, the next to start first. */
  list(now = Date.now()): Maintenance[] {
    return this.#windows
      .map((w) => this.#dto(w, now))
      .toSorted((a, b) => (a.nextStartsAt ?? Infinity) - (b.nextStartsAt ?? Infinity));
  }

  /** Active and future windows starting within `horizonMs`. */
  upcoming(now = Date.now(), horizonMs = 30 * 86_400_000): Maintenance[] {
    return this.list(now).filter(
      (m) => m.status !== 'completed' && m.nextStartsAt !== null && m.nextStartsAt < now + horizonMs,
    );
  }

  /** Windows by state: running now, still to come, or over (newest first). */
  byState(state: 'active' | 'upcoming' | 'past', now = Date.now()): Maintenance[] {
    const all = this.list(now);
    if (state === 'active') return all.filter((m) => m.active);
    if (state === 'upcoming')
      return all.filter((m) => !m.active && m.status === 'scheduled' && m.nextStartsAt !== null);
    return all.filter((m) => m.status === 'completed').toSorted((a, b) => b.endsAt - a.endsAt);
  }

  get(id: string, now = Date.now()): Maintenance {
    const w = this.#windows.find((x) => x.id === id);
    if (!w) throw new NotFoundError(`maintenance "${id}" not found`);
    return this.#dto(w, now);
  }

  async create(
    input: z.output<typeof maintenanceCreateSchema>,
    author: string | null,
    now = Date.now(),
  ): Promise<Maintenance> {
    if (input.recurrence) parseRecurrence(input.startsAt.getTime(), input.recurrence, this.timeZone);
    for (const s of input.services) this.#monitors.require(s);
    const id = newId();
    await this.#db.kysely.transaction().execute(async (trx) => {
      await trx
        .insertInto('maintenances')
        .values({
          id,
          title: input.title,
          description: input.description ?? null,
          starts_at: input.startsAt.getTime(),
          ends_at: input.endsAt.getTime(),
          recurrence: input.recurrence ?? null,
          created_at: now,
          created_by: author,
          status: 'scheduled',
          started_at: null,
          completed_at: null,
        })
        .execute();
      for (const s of input.services)
        await trx.insertInto('maintenance_services').values({ maintenance_id: id, monitor_id: s }).execute();
    });
    await this.reload(now);
    const m = this.get(id, now);
    // A recurring window anchored in the past still has occurrences to announce.
    if (input.notify && m.nextEndsAt !== null && m.nextEndsAt > now)
      await this.#emit({
        kind: 'scheduled',
        maintenance: m,
        occurrence: m.nextStartsAt ?? m.startsAt,
        message: SENTENCE.scheduled,
        at: now,
      });
    return m;
  }

  async update(
    id: string,
    patch: z.output<typeof maintenanceUpdateSchema>,
    now = Date.now(),
  ): Promise<Maintenance> {
    // Another replica may have changed the window since the last refresh; build on the stored one.
    await this.reload(now);
    const w = this.#windows.find((x) => x.id === id);
    if (!w) throw new NotFoundError(`maintenance "${id}" not found`);
    const startsAt = patch.startsAt?.getTime() ?? w.startsAt;
    const endsAt = patch.endsAt?.getTime() ?? w.endsAt;
    if (endsAt <= startsAt) throw new ValidationError('endsAt must be after startsAt');
    const recurrence = patch.recurrence === undefined ? w.recurrence : patch.recurrence;
    if (recurrence) parseRecurrence(startsAt, recurrence, this.timeZone);
    // Services already in the window stay, also when their monitor has left status.yaml.
    for (const s of patch.services ?? []) if (!w.services.includes(s)) this.#monitors.require(s);
    // Only what the patch changes, so a field edited through another replica meanwhile stays as it is.
    const changes = {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.startsAt ? { starts_at: startsAt } : {}),
      ...(patch.endsAt ? { ends_at: endsAt } : {}),
      ...(patch.recurrence !== undefined ? { recurrence } : {}),
    };
    await this.#db.kysely.transaction().execute(async (trx) => {
      // Moving a one-off window into the future schedules it again: a completed one if its start or end
      // moves later, a running one if its start does, so it stops covering the services until then. Other
      // edits keep a start or end posted by hand. The row decides, as the leader may have just started or
      // completed it, so this compares with the stored times.
      const reschedule = trx
        .updateTable('maintenances')
        .set({ status: 'scheduled', started_at: null, completed_at: null })
        .where('id', '=', id)
        .where((eb) => {
          const completed = eb.and([
            eb('status', '=', 'completed'),
            eb.or([eb('starts_at', '<', startsAt), eb('ends_at', '<', endsAt)]),
          ]);
          if (startsAt <= now) return completed;
          return eb.or([
            completed,
            eb.and([eb('status', '!=', 'scheduled'), eb('starts_at', '<', startsAt)]),
          ]);
        });
      if (!recurrence && endsAt > now && Number((await reschedule.executeTakeFirst()).numUpdatedRows) > 0)
        await trx
          .insertInto('maintenance_updates')
          .values({
            id: newId(),
            maintenance_id: id,
            status: 'scheduled',
            message: SENTENCE.scheduled,
            created_at: now,
            author: null,
            notify: 0,
          })
          .execute();
      if (Object.keys(changes).length)
        await trx.updateTable('maintenances').set(changes).where('id', '=', id).execute();
      if (patch.services) {
        await trx.deleteFrom('maintenance_services').where('maintenance_id', '=', id).execute();
        for (const s of new Set(patch.services))
          await trx
            .insertInto('maintenance_services')
            .values({ maintenance_id: id, monitor_id: s })
            .execute();
      }
    });
    await this.reload(now);
    return this.get(id, now);
  }

  /** Posts a status update on a one-off window, e.g. "verifying" or an early "completed". */
  async addUpdate(
    id: string,
    input: z.output<typeof maintenanceUpdateCreateSchema>,
    author: string | null,
    now = Date.now(),
  ): Promise<Maintenance> {
    await this.reload(now);
    const w = this.#windows.find((x) => x.id === id);
    if (!w) throw new NotFoundError(`maintenance "${id}" not found`);
    if (w.recurrence) throw new ConflictError('recurring windows start and complete automatically');
    if (w.status === 'completed') throw new ConflictError('this maintenance is completed');
    await this.#db.kysely.transaction().execute(async (trx) => {
      await trx
        .insertInto('maintenance_updates')
        .values({
          id: newId(),
          maintenance_id: id,
          status: input.status,
          message: input.message,
          created_at: now,
          author,
          notify: input.notify ? 1 : 0,
        })
        .execute();
      await trx
        .updateTable('maintenances')
        .set({
          status: input.status,
          started_at: input.status === 'scheduled' ? null : (w.startedAt ?? now),
          completed_at: input.status === 'completed' ? now : null,
        })
        .where('id', '=', id)
        .execute();
      // The tick must not announce a start that was posted by hand.
      if (input.status !== 'scheduled')
        await trx
          .insertInto('maintenance_occurrences')
          .values({
            maintenance_id: id,
            occurrence_start: w.startsAt,
            reminded_at: now,
            started_at: w.startedAt ?? now,
            completed_at: input.status === 'completed' ? now : null,
          })
          .onConflict((oc) =>
            oc.columns(['maintenance_id', 'occurrence_start']).doUpdateSet({
              started_at: w.startedAt ?? now,
              completed_at: input.status === 'completed' ? now : null,
            }),
          )
          .execute();
    });
    await this.reload(now);
    const m = this.get(id, now);
    if (input.notify)
      await this.#emit({
        kind: 'update',
        maintenance: m,
        occurrence: w.startsAt,
        message: input.message,
        at: now,
      });
    return m;
  }

  /** Deletes a window and returns it as it was. */
  async remove(id: string, now = Date.now()): Promise<Maintenance> {
    await this.reload(now);
    const m = this.get(id, now);
    await this.#db.kysely.transaction().execute(async (trx) => {
      await trx.deleteFrom('maintenance_services').where('maintenance_id', '=', id).execute();
      await trx.deleteFrom('maintenance_updates').where('maintenance_id', '=', id).execute();
      await trx.deleteFrom('maintenance_occurrences').where('maintenance_id', '=', id).execute();
      await trx.deleteFrom('maintenances').where('id', '=', id).execute();
    });
    await this.reload(now);
    return m;
  }

  /**
   * Moves windows along their schedule: reminders, starts and ends. Runs on the leader; every transition is
   * claimed with a conditional write, so a second leader for a moment or a restart never repeats one.
   */
  async tick(now = Date.now()): Promise<void> {
    await this.reload(now);
    let changed = false;
    for (const w of this.#windows) {
      try {
        changed = (await this.#tickWindow(w, now)) || changed;
      } catch (error) {
        log.error('maintenance tick failed', { maintenance: w.id, error });
      }
    }
    if (changed) await this.reload(now);
  }

  async #tickWindow(w: Window, now: number): Promise<boolean> {
    const db = this.#db.kysely;
    let changed = false;
    const claim = async (
      start: number,
      column: 'reminded_at' | 'started_at' | 'completed_at',
      guard?: 'started_at',
    ) => {
      await db
        .insertInto('maintenance_occurrences')
        .values({
          maintenance_id: w.id,
          occurrence_start: start,
          reminded_at: null,
          started_at: null,
          completed_at: null,
        })
        .onConflict((oc) => oc.columns(['maintenance_id', 'occurrence_start']).doNothing())
        .execute();
      let q = db
        .updateTable('maintenance_occurrences')
        .set({ [column]: now })
        .where('maintenance_id', '=', w.id)
        .where('occurrence_start', '=', start)
        .where(column, 'is', null);
      if (guard) q = q.where(guard, 'is not', null);
      return Number((await q.executeTakeFirst()).numUpdatedRows) > 0;
    };
    const record = async (status: MaintenanceStatus, message: string, notify: boolean) => {
      await db
        .insertInto('maintenance_updates')
        .values({
          id: newId(),
          maintenance_id: w.id,
          status,
          message,
          created_at: now,
          author: null,
          notify: notify ? 1 : 0,
        })
        .execute();
      await this.audit?.record(SYSTEM, {
        action: status === 'completed' ? 'maintenance.auto_complete' : 'maintenance.auto_start',
        entityType: 'maintenance',
        entityId: w.id,
        summary: `${status === 'completed' ? 'Completed' : 'Started'} maintenance “${w.title}” on schedule`,
      });
    };
    const emit = async (kind: Exclude<MaintenanceEventKind, 'update'>, occ: number, notify: boolean) => {
      if (!notify) return;
      await this.reload(now);
      await this.#emit({
        kind,
        maintenance: this.get(w.id, now),
        occurrence: occ,
        message: SENTENCE[kind],
        at: now,
      });
    };

    // Reminder before the next start.
    const next = occurrence(w, now);
    if (
      this.reminderBeforeMs > 0 &&
      next &&
      next.start > now &&
      next.start - this.reminderBeforeMs <= now &&
      (w.recurrence || w.status === 'scheduled') &&
      (await claim(next.start, 'reminded_at'))
    ) {
      changed = true;
      await emit('reminder', next.start, true);
    }

    const last = lastStarted(w, now);
    if (!last) return changed;
    const lateStart = now - last.start > LATE_MS;
    const lateEnd = now - last.end > LATE_MS;

    if (!w.recurrence) {
      if (w.status === 'completed') return changed;
      if (now < last.end && w.status === 'scheduled') {
        const res = await db
          .updateTable('maintenances')
          .set({ status: 'in_progress', started_at: now })
          .where('id', '=', w.id)
          .where('status', '=', 'scheduled')
          .executeTakeFirst();
        if (Number(res.numUpdatedRows) > 0 && (await claim(last.start, 'started_at'))) {
          await record('in_progress', SENTENCE.started, !lateStart);
          await emit('started', last.start, !lateStart);
          changed = true;
        }
      }
      if (now >= last.end) {
        // Always completed at the planned end, also while verifying.
        const res = await db
          .updateTable('maintenances')
          .set({ status: 'completed', completed_at: last.end, started_at: w.startedAt ?? last.start })
          .where('id', '=', w.id)
          .where('status', '!=', 'completed')
          .executeTakeFirst();
        if (Number(res.numUpdatedRows) > 0) {
          await claim(last.start, 'completed_at');
          await record('completed', SENTENCE.completed, !lateEnd);
          await emit('completed', last.start, !lateEnd);
          changed = true;
        }
      }
      return changed;
    }

    // Recurring: the latest occurrence starts, and ends once its time is up (only if it was started).
    if (now < last.end) {
      if (await claim(last.start, 'started_at')) {
        await record('in_progress', SENTENCE.started, !lateStart);
        await emit('started', last.start, !lateStart);
        changed = true;
      }
    } else if (await claim(last.start, 'completed_at', 'started_at')) {
      await record('completed', SENTENCE.completed, !lateEnd);
      await emit('completed', last.start, !lateEnd);
      changed = true;
    }
    return changed;
  }

  async #emit(event: MaintenanceEvent): Promise<void> {
    if (this.notifyChannels && this.#notifier) {
      try {
        await this.#notifier.send({
          kind: 'maintenance',
          maintenance: event.maintenance,
          event: event.kind,
          message: event.message,
          at: event.at,
        });
      } catch (error) {
        log.error('maintenance notification failed', { error });
      }
    }
    for (const l of this.listeners) {
      try {
        await l(event);
      } catch (error) {
        log.error('maintenance listener failed', { error });
      }
    }
  }
}
