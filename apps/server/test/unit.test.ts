import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatDuration, monitorSpecSchema, parseDuration, storedMonitorSpecSchema } from '@heartline/shared';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { effectiveScope, roleFromGroups } from '../src/auth/roles.ts';
import { evaluateResponse } from '../src/checks/http.ts';
import { parsePingOutput, pingArgs } from '../src/checks/network.ts';
import { interpretPluginOutput } from '../src/checks/plugins.ts';
import { ConfigError, interpolateEnv, parseConfig } from '../src/config/load.ts';
import { configSchema, oidcProviderSchema } from '../src/config/schema.ts';
import { checkSecret, devOrigins, readEnv } from '../src/env.ts';
import { render, teamsPayload } from '../src/notify/index.ts';
import { confirmMail } from '../src/notify/subscriber-mail.ts';
import { periodOf } from '../src/scheduler/scheduler.ts';
import type { LoadedMonitor } from '../src/services/monitors.ts';
import { Schedule, occurrence } from '../src/services/maintenance.ts';
import { dayState, uptimeOf } from '../src/services/queries.ts';
import { nextState, p95 } from '../src/status/engine.ts';
import { dayKey, zonedToInstant } from '@heartline/shared';
import { newOrderedId } from '../src/util/ids.ts';
import { log } from '../src/util/log.ts';
import { dayRange, lastDays } from '../src/util/time.ts';

const rollup = (
  o: Partial<{ checks: number; up: number; degraded: number; down: number; maintenance: number }>,
) => ({
  day: '2026-11-01',
  checks: 0,
  up: 0,
  degraded: 0,
  down: 0,
  maintenance: 0,
  latency_sum: 0,
  latency_count: 0,
  latency_max: 0,
  latency_p95: null,
  ...o,
});

const errorOf = (yaml: string) => {
  try {
    parseConfig(yaml);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('parsed');
};

describe('durations', () => {
  it('parses compound durations', () => {
    expect(parseDuration('800ms')).toBe(800);
    expect(parseDuration('1h30m')).toBe(5_400_000);
    expect(parseDuration(15)).toBe(15);
    expect(formatDuration(60_000)).toBe('1m');
  });
  it('rejects garbage', () => {
    expect(() => parseDuration('10 parsecs')).toThrow('Invalid duration');
    expect(() => parseDuration('5x')).toThrow('Invalid duration');
  });
});

describe('config', () => {
  it('interpolates env vars with defaults and fails on missing ones', () => {
    expect(interpolateEnv({ a: '${X}', b: ['${Y:-fallback}'] }, { X: 'one' })).toEqual({
      a: 'one',
      b: ['fallback'],
    });
    expect(() => interpolateEnv({ secret: '${MISSING}' }, {})).toThrow(/MISSING/);
  });

  it('applies defaults to a minimal config', () => {
    const cfg = parseConfig(
      'groups:\n  - name: Web\n    monitors:\n      - { id: a, name: A, type: http, url: "https://a.example" }\n',
    );
    const m = cfg.groups[0]?.monitors[0];
    expect(m).toMatchObject({ interval: 60_000, timeout: 10_000, failureThreshold: 2, method: 'GET' });
    expect(cfg.site.timezone).toBe('UTC');
    expect(cfg.retention.rawDays).toBe(30);
  });

  it('reports duplicate ids and unknown notifiers', () => {
    const yaml = `groups:
  - name: Web
    monitors:
      - { id: a, name: A, type: tcp, host: x, port: 1, notify: [nope] }
      - { id: a, name: B, type: tcp, host: y, port: 2 }`;
    expect(() => parseConfig(yaml)).toThrow(ConfigError);
    expect(() => parseConfig(yaml)).toThrow(/duplicate monitor id "a"[\s\S]*|unknown notifier "nope"/);
  });

  it('applies YAML merge keys', () => {
    const cfg = parseConfig(`
notifiers:
  - { id: teams, type: teams, webhookUrl: "https://hooks.example/teams" }
groups:
  - name: Web
    monitors:
      - &tcp { id: a, name: A, type: tcp, host: a.example, port: 22, interval: 15s, notify: [teams] }
      - { <<: *tcp, id: b, name: B, host: b.example }
`);
    expect(cfg.groups[0]?.monitors[1]).toMatchObject({
      id: 'b',
      host: 'b.example',
      port: 22,
      interval: 15_000,
      notify: ['teams'],
    });
  });

  it('does not warn about anchors kept under a top-level x- key', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const cfg = parseConfig(`
x-ssh: &ssh { type: tcp, port: 22, interval: 15s }
groups:
  - name: Web
    monitors:
      - { <<: *ssh, id: a, name: A, host: a.example }
`);
    expect(cfg.groups[0]?.monitors[0]).toMatchObject({ port: 22, interval: 15_000 });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('warns about keys it does not know', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    parseConfig(`
site: { title: Status, publc: false }
groups:
  - name: Web
    monitor:
      - { id: a, name: A, type: tcp, host: a.example, port: 22 }
    monitors:
      - { id: b, name: B, type: tls, host: b.example, degradedAfter: 1s, headers: { x-a: b } }
`);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('ignored'), {
      keys: [
        'site.publc',
        'groups[0].monitor',
        'groups[0].monitors[0].degradedAfter',
        'groups[0].monitors[0].headers',
      ],
    });
    // The shipped configs use most fields; none of them may warn.
    warn.mockClear();
    const env = {
      ADMIN_PASSWORD: 'a-long-password',
      TEAMS_WEBHOOK_URL: 'https://hooks.example/teams',
      SMTP_USER: 'u',
      SMTP_PASSWORD: 'p',
      GITEA_CLIENT_ID: 'id',
      GITEA_CLIENT_SECRET: 'secret',
    };
    for (const file of [
      'status.example.yaml',
      'deploy/docker/status.yaml',
      'deploy/kustomize/base/status.yaml',
      'dev/status.yaml',
      'dev/demo/status.yaml',
    ])
      parseConfig(readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8'), env);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rejects rate-limit windows and confirmation links too short to work', () => {
    expect(() => parseConfig('rateLimit: { subscribe: { max: 10, window: 0 } }')).toThrow(
      /must be at least 1s[\s\S]*rateLimit\.subscribe\.window/,
    );
    expect(() => parseConfig('subscribers: { confirmTtl: 15 }')).toThrow(/subscribers\.confirmTtl/);
    expect(parseConfig('subscribers: { confirmTtl: 15m }').subscribers.confirmTtl).toBe(900_000);
    // Short links work, but a slow mail can arrive after its link expired.
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(parseConfig('subscribers: { confirmTtl: 5m }').subscribers.confirmTtl).toBe(300_000);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('subscribers.confirmTtl'), {
      confirmTtl: '5m',
    });
    warn.mockRestore();
  });

  it('warns about reminders that would go out with nearly every check', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(parseConfig('notifications: { reminderEvery: 30 }').notifications.reminderEvery).toBe(30);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('notifications.reminderEvery'), {
      reminderEvery: '30ms',
    });
    warn.mockClear();
    parseConfig('notifications: { reminderEvery: 30m }');
    parseConfig('notifications: { reminderEvery: 0 }');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rejects an unknown time zone', () => {
    expect(() => parseConfig('site: { timezone: Europe/Berln }')).toThrow(/site\.timezone/);
    expect(parseConfig('site: { timezone: America/New_York }').site.timezone).toBe('America/New_York');
  });

  it('locates YAML and duration errors without repeating what the file says', () => {
    expect(errorOf('site: { title: T }\nsmtp: { password: hunter2-secret }}}\n')).toBe(
      'status.yaml is not valid YAML at line 2, column 35: unexpected token',
    );
    // yaml's own reasons quote the token, and an unquoted password may start with `*`, `|`, `>` or `!`.
    expect(errorOf('smtp:\n  password: |hunter2-secret\n')).toBe(
      'status.yaml is not valid YAML at line 2, column 14: unexpected token',
    );
    expect(errorOf('smtp:\n  password: *hunter2-secret\n')).toBe(
      'status.yaml is not valid YAML: an alias (*name) has no anchor; quote values that start with *',
    );
    // Other alias problems quote nothing and keep yaml's reason.
    expect(errorOf(`defaults: &d { interval: 1m }\nmany: [${Array(101).fill('*d').join(', ')}]\n`)).toBe(
      'status.yaml is not valid YAML: Excessive alias count indicates a resource exhaustion attack',
    );
    // An unknown tag is a warning; yaml prints those with the tag itself.
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      // A key heartline knows, so the only warning is the tag's.
      parseConfig('site:\n  title: !hunter2-secret\n');
      expect(emit).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([['status.yaml at line 2, column 10: tag resolve failed']]);
    } finally {
      emit.mockRestore();
      warn.mockRestore();
    }
    const duration = errorOf(
      'groups:\n  - name: Web\n    monitors:\n      - { id: a, name: A, type: icmp, host: x, interval: hunter2-secret }\n',
    );
    expect(duration).toContain('interval');
    expect(duration).not.toContain('hunter2');
  });

  it('rejects invalid monitor ids', () => {
    expect(monitorSpecSchema.safeParse({ id: 'Bad Id', name: 'x', type: 'icmp', host: 'h' }).success).toBe(
      false,
    );
  });

  it('names every option in the docs', () => {
    const docs = ['configuration', 'software', 'subscribers', 'auth']
      .map((name) =>
        readFileSync(fileURLToPath(new URL(`../../../docs/${name}.md`, import.meta.url)), 'utf8'),
      )
      .join('\n');
    // Every key of the settings blocks is named somewhere; lists (groups, notifiers, …) are shown by example.
    // Best effort: only the key's own name is looked for, so a new key called enabled, max or window passes.
    const options = (schema: z.ZodType, path: string): string[] => {
      if (schema instanceof z.ZodDefault || schema instanceof z.ZodOptional)
        return options(schema.unwrap() as z.ZodType, path);
      if (!(schema instanceof z.ZodObject)) return [];
      return Object.entries(schema.shape).flatMap(([key, value]) => {
        const option = path ? `${path}.${key}` : key;
        return [option, ...options(value as z.ZodType, option)];
      });
    };
    const missing = options(configSchema, '').filter(
      (option) => !new RegExp(`\\b${option.split('.').at(-1)}\\b`).test(docs),
    );
    expect(missing).toEqual([]);
  });
});

describe('monitor specs', () => {
  const tcp = { id: 't', name: 'T', type: 'tcp', host: 'db.example', port: 5432 };
  const issues = (spec: object) =>
    monitorSpecSchema
      .safeParse({ ...tcp, ...spec })
      .error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  const period = (spec: object) =>
    periodOf({ spec: storedMonitorSpecSchema.parse({ ...tcp, ...spec }) } as LoadedMonitor);

  it('keep intervals and timeouts within what the scheduler can run', () => {
    expect(issues({ interval: 60 })).toEqual([
      'interval: must be at least 1s (a number without a unit is milliseconds)',
    ]);
    expect(issues({ interval: '0s', timeout: 0 })).toHaveLength(2);
    expect(issues({ timeout: '30d' })).toEqual(['timeout: must be at most 24d']);
    expect(issues({ interval: '1s', timeout: '100ms' })).toBeUndefined();
    expect(issues({ type: 'push', interval: '0s' })).toHaveLength(1);
    // Saved monitors are read without these rules, so none disappears after an upgrade.
    expect(storedMonitorSpecSchema.safeParse({ ...tcp, interval: 60, timeout: 0 }).success).toBe(true);
  });

  it('reject settings the checks cannot run', () => {
    const http = { type: 'http', url: 'https://h.example' };
    expect(issues({ ...http, expect: { bodyRegex: '([a-z' } })).toEqual([
      'expect.bodyRegex: invalid regular expression',
    ]);
    expect(issues({ ...http, expect: { status: [] } })).toEqual([
      'expect.status: list at least one status code, or leave it out for any 2xx or 3xx',
    ]);
    expect(issues({ type: 'icmp', host: '-s65507' })).toEqual(['host: cannot start with "-"']);
    expect(issues({ type: 'dns', host: 'example.com', server: 'dns.google' })).toEqual([
      'server: must be an IP address, optionally with a port: 1.1.1.1, 1.1.1.1:53 or [2606:4700::1111]:53',
    ]);
    for (const server of ['1.1.1.1', '1.1.1.1:53', '2606:4700::1111', '[2606:4700::1111]:53'])
      expect(issues({ type: 'dns', host: 'example.com', server })).toBeUndefined();
    expect(storedMonitorSpecSchema.safeParse({ ...tcp, ...http, expect: { bodyRegex: '(' } }).success).toBe(
      true,
    );
  });

  it('are scheduled no faster than every second and no slower than a timer can wait', () => {
    expect(period({ interval: '30s' })).toBe(30_000);
    expect(period({ interval: 0 })).toBe(1000);
    expect(period({ interval: '30d' })).toBe(2 ** 31 - 1);
    expect(period({ type: 'push', interval: '1d' })).toBe(60_000);
  });
});

/** How long the confirmation mail says its link works. */
const lifetime = (ms: number) =>
  confirmMail('Status', 'https://s.example/c', ms).text.match(/works for ([^.]+)\./)?.[1];

describe('subscriber mails', () => {
  it('say how long a confirmation link works in words', () => {
    expect(lifetime(15 * 60_000)).toBe('15 minutes');
    // Never longer than it really works.
    expect(lifetime(90_000)).toBe('1 minute');
    expect(lifetime(3_600_000)).toBe('1 hour');
    expect(lifetime(36 * 3_600_000)).toBe('36 hours');
    expect(lifetime(2 * 86_400_000)).toBe('2 days');
  });
});

describe('state machine', () => {
  it('only reports failures after the threshold', () => {
    let s = { status: 'operational' as const, failures: 0 } as { status: string; failures: number };
    s = nextState(s as never, 'down', 3, false);
    expect(s).toEqual({ status: 'operational', failures: 1 });
    s = nextState(s as never, 'down', 3, false);
    s = nextState(s as never, 'down', 3, false);
    expect(s).toEqual({ status: 'down', failures: 3 });
    expect(nextState(s as never, 'up', 3, false)).toEqual({ status: 'operational', failures: 0 });
  });
  it('reports degraded vs down by the latest result and honours maintenance', () => {
    expect(nextState({ status: 'operational', failures: 1 }, 'degraded', 2, false).status).toBe('degraded');
    expect(nextState({ status: 'down', failures: 5 }, 'down', 2, true).status).toBe('maintenance');
    expect(nextState({ status: 'maintenance', failures: 0 }, 'down', 2, false).status).toBe('unknown');
  });
  it('computes p95', () => {
    expect(p95([])).toBeNull();
    expect(p95(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(95);
  });
});

describe('rollups', () => {
  it('derives day states', () => {
    expect(dayState(undefined)).toBe('nodata');
    expect(dayState(rollup({ checks: 100, up: 100 }))).toBe('operational');
    expect(dayState(rollup({ checks: 100, up: 99, down: 1 }))).toBe('degraded');
    expect(dayState(rollup({ checks: 100, up: 90, down: 10 }))).toBe('down');
    expect(dayState(rollup({ checks: 100, up: 90, degraded: 10 }))).toBe('degraded');
    expect(dayState(rollup({ checks: 10, maintenance: 10 }))).toBe('maintenance');
  });
  it('computes uptime excluding maintenance and counting degraded as up', () => {
    expect(uptimeOf([rollup({ checks: 100, up: 50, degraded: 49, down: 1 })])).toBe(99);
    expect(uptimeOf([rollup({ checks: 10, up: 5, maintenance: 5 })])).toBe(100);
    expect(uptimeOf([])).toBeNull();
  });
});

describe('time zones', () => {
  it('computes calendar days and DST-aware ranges', () => {
    expect(dayKey(Date.UTC(2026, 10, 1, 23, 30), 'Europe/Berlin')).toBe('2026-11-02');
    const [start, end] = dayRange('2026-10-25', 'Europe/Berlin'); // DST ends: 25 hour day
    expect(end - start).toBe(25 * 3_600_000);
    expect(lastDays(3, Date.UTC(2026, 10, 1, 12), 'UTC')).toEqual(['2026-10-30', '2026-10-31', '2026-11-01']);
  });
});

describe('http evaluation', () => {
  const spec = monitorSpecSchema.parse({
    id: 'h',
    name: 'h',
    type: 'http',
    url: 'https://h.example',
    expect: { status: [200], json: { 'checks.0.ok': true } },
  });
  it('validates status codes and JSON paths', () => {
    if (spec.type !== 'http') throw new Error('unreachable');
    expect(evaluateResponse(spec, 200, '{"checks":[{"ok":true}]}')).toBeNull();
    expect(evaluateResponse(spec, 503, '')).toMatch(/HTTP 503/);
    expect(evaluateResponse(spec, 200, '{"checks":[{"ok":false}]}')).toMatch(/checks.0.ok is false/);
    expect(evaluateResponse(spec, 200, 'nope')).toMatch(/not valid JSON/);
  });
});

describe('plugin output', () => {
  it('maps exit codes and JSON overrides', () => {
    expect(interpretPluginOutput(0, '', '', 5)).toEqual({ status: 'up', latencyMs: 5, message: null });
    expect(interpretPluginOutput(2, 'queue long\n', '', 5).status).toBe('degraded');
    expect(interpretPluginOutput(7, '', 'boom\n', 5)).toMatchObject({ status: 'down', message: 'boom' });
    expect(interpretPluginOutput(0, 'x\n{"status":"down","latency_ms":9,"message":"m"}', '', 5)).toEqual({
      status: 'down',
      latencyMs: 9,
      message: 'm',
    });
  });
  it('parses ping output', () => {
    expect(parsePingOutput('64 bytes from 1.1.1.1: icmp_seq=0 ttl=57 time=12.4 ms')).toBe(12);
  });
  it('never passes the host to ping as an option', () => {
    expect(pingArgs('-c2', 2500, 'linux')).toEqual(['-c', '1', '-W', '3', '--', '-c2']);
    expect(pingArgs('db.example', 800, 'darwin')).toEqual(['-c', '1', '-t', '1', '--', 'db.example']);
  });
});

describe('maintenance recurrence', () => {
  const start = Date.UTC(2026, 10, 1, 2, 0); // Sunday 02:00 UTC
  const recurrence = 'FREQ=WEEKLY;BYDAY=SU';
  const w = {
    startsAt: start,
    endsAt: start + 30 * 60_000,
    recurrence,
    schedule: new Schedule(start, start + 30 * 60_000, recurrence),
  };
  it('finds the active and next occurrences', () => {
    expect(occurrence(w, start + 10 * 60_000)).toEqual({ start, end: start + 30 * 60_000 });
    expect(occurrence(w, start + 60 * 60_000)?.start).toBe(start + 7 * 86_400_000);
    expect(occurrence({ ...w, recurrence: null }, start + 60 * 60_000)).toBeNull();
  });

  // Wall-clock time in a zone, e.g. local('Europe/Berlin', 2026, 7, 5, 2) for 5 July 2026 02:00.
  const local = (tz: string, y: number, mo: number, d: number, h: number, mi = 0) =>
    zonedToInstant(Date.UTC(y, mo - 1, d, h, mi), tz);
  const starts = (tz: string, first: number, rule: string, from: number, count: number) => {
    const s = new Schedule(first, first + 30 * 60_000, rule, tz);
    const out: number[] = [];
    for (let at = from; out.length < count;) {
      const next = s.occurrence(at)?.start as number;
      out.push(next);
      at = next + 31 * 60_000;
    }
    return out;
  };

  it('repeats at the same local time across daylight saving time', () => {
    const berlin = 'Europe/Berlin';
    const first = local(berlin, 2026, 1, 4, 2); // Sunday 02:00 CET
    expect(starts(berlin, first, 'FREQ=WEEKLY', local(berlin, 2026, 7, 1, 0), 1)).toEqual([
      local(berlin, 2026, 7, 5, 2),
    ]);
    // Summer time starts on 28 March 2027.
    expect(
      starts(berlin, local(berlin, 2027, 3, 26, 22), 'FREQ=DAILY', local(berlin, 2027, 3, 27, 23), 2),
    ).toEqual([local(berlin, 2027, 3, 28, 22), local(berlin, 2027, 3, 29, 22)]);
  });

  it('matches BYDAY and month days against the local date', () => {
    const la = 'America/Los_Angeles';
    // Sunday 18:00 in Los Angeles is Monday in UTC.
    expect(
      starts(la, local(la, 2026, 12, 13, 18), 'FREQ=WEEKLY;BYDAY=SU', local(la, 2026, 12, 14, 0), 3),
    ).toEqual([local(la, 2026, 12, 20, 18), local(la, 2026, 12, 27, 18), local(la, 2027, 1, 3, 18)]);
    // 00:30 on the 1st in Berlin is the 31st in UTC, which most months do not have.
    const berlin = 'Europe/Berlin';
    expect(
      starts(berlin, local(berlin, 2027, 1, 1, 0, 30), 'FREQ=MONTHLY', local(berlin, 2027, 1, 2, 0), 4),
    ).toEqual([
      local(berlin, 2027, 2, 1, 0, 30),
      local(berlin, 2027, 3, 1, 0, 30),
      local(berlin, 2027, 4, 1, 0, 30),
      local(berlin, 2027, 5, 1, 0, 30),
    ]);
  });
});

describe('roles', () => {
  const provider = oidcProviderSchema.parse({
    id: 'gitea',
    name: 'Gitea',
    discoveryUrl: 'https://git.example/.well-known/openid-configuration',
    clientId: 'c',
    clientSecret: 's',
    roles: { 'org:owners': 'admin', 'org:ops': 'editor' },
  });
  it('maps groups to the highest role or the default', () => {
    expect(roleFromGroups(provider, ['org', 'org:ops'])).toBe('editor');
    expect(roleFromGroups(provider, ['org:ops', 'org:owners'])).toBe('admin');
    expect(roleFromGroups(provider, ['other'])).toBe('none');
  });
  it('caps token scopes by role', () => {
    expect(effectiveScope('viewer', ['admin'])).toBe('read');
    expect(effectiveScope('admin', ['read'])).toBe('read');
    expect(effectiveScope('editor', ['write', 'read'])).toBe('write');
    expect(effectiveScope('admin', [])).toBeNull();
  });
});

describe('notifications', () => {
  it('renders an adaptive card for Teams', () => {
    const m = render(
      {
        kind: 'status',
        service: { id: 'gitea', name: 'Gitea' },
        from: 'operational',
        to: 'down',
        message: 'HTTP 502',
        at: 0,
      },
      'https://status.example',
      'Status',
    );
    expect(m.title).toBe('Gitea is down');
    const card = teamsPayload(m) as {
      attachments: { content: { body: { text?: string }[]; actions: { url: string }[] } }[];
    };
    expect(card.attachments[0]?.content.body[0]?.text).toBe('Gitea is down');
    expect(card.attachments[0]?.content.actions[0]?.url).toBe('https://status.example/services/gitea');
  });
});

describe('newOrderedId', () => {
  it('makes UUIDv7s that sort in creation order, also within one millisecond and when the clock steps back', () => {
    const t = Date.now();
    const ids = [newOrderedId(t), newOrderedId(t), newOrderedId(t), newOrderedId(t - 5), newOrderedId(t + 1)];
    for (const id of ids)
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('environment', () => {
  it('needs a real AUTH_SECRET, except for development on a loopback BASE_URL', () => {
    const local = readEnv({});
    expect(() => checkSecret(local)).not.toThrow();
    expect(devOrigins(local)).toEqual(['http://localhost:5173']);
    // Run from source without NODE_ENV on a public URL: that is no development setup.
    const fromSource = readEnv({ BASE_URL: 'https://status.example.com' });
    expect(() => checkSecret(fromSource)).toThrow(/AUTH_SECRET must be set/);
    expect(devOrigins(fromSource)).toEqual([]);
    expect(() => checkSecret(readEnv({ NODE_ENV: 'production', AUTH_SECRET: '' }))).toThrow(
      /AUTH_SECRET must be set/,
    );
    // The placeholder of the example Secret is public.
    expect(() =>
      checkSecret(readEnv({ NODE_ENV: 'production', AUTH_SECRET: 'change-me-to-48-random-characters' })),
    ).toThrow(/example value/);
    const real = readEnv({ BASE_URL: 'https://status.example.com', BETTER_AUTH_SECRET: 'f'.repeat(48) });
    expect(() => checkSecret(real)).not.toThrow();
    expect(real.authSecret).toBe('f'.repeat(48));
  });

  it('refuses values that make no sense, naming the variable', () => {
    expect(readEnv({ PORT: '' }).port).toBe(3000);
    expect(readEnv({ PORT: '8080', BASE_URL: '' }).baseUrl).toBe('http://localhost:8080');
    expect(() => readEnv({ PORT: 'abc' })).toThrow(/PORT must be a port number/);
    expect(() => readEnv({ PORT: '0' })).toThrow(/PORT must be a port number/);
    expect(() => readEnv({ BASE_URL: 'status.example.com' })).toThrow(/BASE_URL must be an http\(s\) URL/);
    expect(() => readEnv({ BASE_URL: 'ftp://status.example.com' })).toThrow(/BASE_URL must be/);
    expect(readEnv({ MCP_ENABLED: 'off', HEARTLINE_OFFLINE: ' On ' })).toMatchObject({
      mcpEnabled: false,
      offline: true,
    });
    expect(readEnv({ MCP_ENABLED: '', HEARTLINE_OFFLINE: '' })).toMatchObject({
      mcpEnabled: true,
      offline: false,
    });
    expect(readEnv({ MCP_ENABLED: 'Disabled', HEARTLINE_OFFLINE: 'enabled' })).toMatchObject({
      mcpEnabled: false,
      offline: true,
    });
    expect(() => readEnv({ MCP_ENABLED: 'maybe' })).toThrow(/MCP_ENABLED must be true or false/);
  });
});
