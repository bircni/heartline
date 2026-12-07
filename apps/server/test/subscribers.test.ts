import type { AuditEntryDto, SubscriptionDto } from '@heartline/shared';
import { sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubscriberService } from '../src/services/subscribers.ts';
import { log } from '../src/util/log.ts';
import { ADMIN, type Harness, harness } from './helpers.ts';

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const yaml = (subscribers = '', site = '') => `
site: { title: Mail status, timezone: UTC ${site} }
groups:
  - name: Web
    monitors:
      - { id: web, name: Website, type: tcp, host: 127.0.0.1, port: 1, autoIncident: true }
      - { id: api, name: API, type: tcp, host: 127.0.0.1, port: 1 }
notifiers:
  - { id: mail, type: email, from: status@example.com, to: [ops@example.com], smtp: { host: smtp.example.com } }
subscribers:
  confirmTtl: 1h
${subscribers}
auth:
  users:
    - { email: ${ADMIN.email}, name: Admin, password: ${ADMIN.password}, role: admin }
`;

/** The `t` token of the first link in the latest mail to `to` that goes to `path`. */
function linkToken(to: string, path: string): string {
  const mail = h!.mails.filter((m) => m.to === to).at(-1);
  const m = mail?.text.match(new RegExp(`${path}\\?t=([^\\s&]+)`));
  if (!m?.[1]) throw new Error(`no ${path} link in mail to ${to}`);
  return decodeURIComponent(m[1]);
}

async function subscribe(email: string, extra: Record<string, unknown> = {}) {
  const res = await h!.request('/api/v1/subscribers', { method: 'POST', json: { email, ...extra } });
  expect(res.status).toBe(202);
  await h!.runtime.subscribers.dispatch();
  const confirm = await h!.request('/api/v1/subscribers/confirm', {
    method: 'POST',
    json: { token: linkToken(email, '/subscriptions/confirm') },
  });
  expect(confirm.status).toBe(200);
  return ((await confirm.json()) as { manageToken: string }).manageToken;
}

const incident = async (cookie: string, body: Record<string, unknown>) =>
  (
    await h!.request('/api/v1/admin/incidents', {
      method: 'POST',
      cookie,
      json: { message: 'Looking into it.', ...body },
    })
  ).json();

/** Outbox rows for the prune test. */
const delivery = (id: string, status: 'pending' | 'sent' | 'failed', at: number) => ({
  id,
  kind: 'confirm' as const,
  event_id: null,
  subscriber_id: 'gone',
  dedupe: id,
  status,
  attempts: 0,
  next_attempt_at: at,
  locked_until: null,
  sent_at: null,
  error: null,
  created_at: at,
});
const event = (id: string, at: number, expandedAt: number | null) => ({
  id,
  type: 'incident',
  dedupe_key: null,
  payload: '{}',
  created_at: at,
  expanded_at: expandedAt,
});

describe('subscribers', () => {
  it('sign up with double opt-in and manage their choices', async () => {
    h = await harness(yaml());
    const boot = await (await h.request('/api/v1/site')).json();
    expect(boot.subscribe).toEqual({ enabled: true, email: true, events: ['incidents', 'maintenance'] });

    await h.request('/api/v1/subscribers', { method: 'POST', json: { email: 'Ann@Example.com' } });
    await h.runtime.subscribers.dispatch();
    expect(h.mails.map((m) => [m.to, m.subject])).toEqual([
      ['ann@example.com', 'Confirm your subscription to Mail status'],
    ]);
    // Not active until confirmed.
    const cookie = await h.login();
    await incident(cookie, { title: 'Before confirming' });
    await h.runtime.subscribers.dispatch();
    expect(h.mails).toHaveLength(1);

    const { manageToken } = await (
      await h.request('/api/v1/subscribers/confirm', {
        method: 'POST',
        json: { token: linkToken('ann@example.com', '/subscriptions/confirm') },
      })
    ).json();
    const me: SubscriptionDto = await (
      await h.request('/api/v1/subscribers/me', { headers: { 'x-subscriber-token': manageToken } })
    ).json();
    expect(me).toMatchObject({
      email: 'ann@example.com',
      status: 'active',
      events: ['incidents', 'maintenance'],
      components: 'all',
    });
    expect(me.available.services.map((s) => s.id)).toEqual(['web', 'api']);

    const changed: SubscriptionDto = await (
      await h.request('/api/v1/subscribers/me', {
        method: 'PATCH',
        headers: { 'x-subscriber-token': manageToken },
        json: { events: ['incidents', 'componentStatus'], components: ['api'] },
      })
    ).json();
    // componentStatus is not offered by this site, so it is dropped.
    expect(changed).toMatchObject({ events: ['incidents'], components: ['api'] });

    // Signing up again with a subscribed address sends the manage link, with the same answer as always.
    expect(
      (await h.request('/api/v1/subscribers', { method: 'POST', json: { email: 'ann@example.com' } })).status,
    ).toBe(202);
    // Within 5 minutes of the last mail nothing more is sent; later the manage link is.
    await h.runtime.subscribers.dispatch();
    expect(h.mails.at(-1)?.subject).toBe('Confirm your subscription to Mail status');
    const later = Date.now() + 10 * 60_000;
    await h.runtime.subscribers.subscribe({ email: 'ann@example.com', components: 'all' }, later);
    await h.runtime.subscribers.dispatch(later);
    expect(h.mails.at(-1)?.subject).toBe('Your subscription to Mail status');
    expect(
      (await h.request('/api/v1/subscribers', { method: 'POST', json: { email: 'not-an-email' } })).status,
    ).toBe(400);
  });

  it('get the same answer for repeated service ids, subscribed or not', async () => {
    h = await harness(yaml());
    await subscribe('active@example.com');
    await h.request('/api/v1/subscribers', { method: 'POST', json: { email: 'pending@example.com' } });
    const statuses = [];
    for (const email of ['active@example.com', 'pending@example.com', 'new@example.com'])
      statuses.push(
        (
          await h.request('/api/v1/subscribers', {
            method: 'POST',
            json: { email, components: ['api', 'api'] },
          })
        ).status,
      );
    expect(statuses).toEqual([202, 202, 202]);
    const cookie = await h.login();
    const list = await (await h.request('/api/v1/admin/subscribers', { cookie })).json();
    expect(list.find((s: { email: string }) => s.email === 'new@example.com').components).toEqual(['api']);
  });

  it('sign up the same address at once without an error or a second mail', async () => {
    h = await harness(yaml());
    const answers = await Promise.all(
      [1, 2, 3].map(() =>
        h!.request('/api/v1/subscribers', { method: 'POST', json: { email: 'twice@example.com' } }),
      ),
    );
    expect(answers.map((r) => r.status)).toEqual([202, 202, 202]);
    await h.runtime.subscribers.dispatch();
    expect(h.mails.map((m) => m.to)).toEqual(['twice@example.com']);
  });

  it('get their link on the next try when it could not be queued', async () => {
    h = await harness(yaml());
    const db = h.runtime.db.kysely;
    const signUp = () =>
      h!.request('/api/v1/subscribers', { method: 'POST', json: { email: 'retry@example.com' } });
    // The outbox write fails once, e.g. on a full disk.
    const pg = h.runtime.db.kind === 'postgres';
    if (pg) {
      await sql`create function disk_full() returns trigger language plpgsql
        as $$ begin raise exception 'disk full'; end $$`.execute(db);
      await sql`create trigger outbox_down before insert on subscriber_deliveries
        for each row execute function disk_full()`.execute(db);
    } else
      await sql`create trigger outbox_down before insert on subscriber_deliveries
        begin select raise(abort, 'disk full'); end`.execute(db);
    expect((await signUp()).status).toBe(500);
    await (
      pg ? sql`drop trigger outbox_down on subscriber_deliveries` : sql`drop trigger outbox_down`
    ).execute(db);
    expect((await signUp()).status).toBe(202);
    await h.runtime.subscribers.dispatch();
    expect(h.mails.map((m) => m.to)).toEqual(['retry@example.com']);
  });

  it('reject tampered, expired and stale links', async () => {
    h = await harness(yaml());
    await h.request('/api/v1/subscribers', { method: 'POST', json: { email: 'bob@example.com' } });
    await h.runtime.subscribers.dispatch();
    const token = linkToken('bob@example.com', '/subscriptions/confirm');
    const [payload, sig] = token.split('.');
    const forged = `${Buffer.from(Buffer.from(payload!, 'base64url').toString().replace('confirm', 'manage')).toString('base64url')}.${sig}`;
    expect(
      (await h.request('/api/v1/subscribers/me', { headers: { 'x-subscriber-token': forged } })).status,
    ).toBe(400);
    await expect(h.runtime.subscribers.confirm(token, Date.now() + 2 * 3_600_000)).rejects.toThrow(/expired/);
    for (const json of [null, { token: 5 }, {}])
      expect((await h.request('/api/v1/subscribers/confirm', { method: 'POST', json })).status).toBe(400);

    const { manageToken } = await h.runtime.subscribers.confirm(token);
    expect(
      (
        await h.request(`/api/v1/subscribers/unsubscribe?t=${encodeURIComponent(manageToken)}`, {
          method: 'POST',
        })
      ).status,
    ).toBe(204);
    // Unsubscribing invalidates every earlier link.
    expect(
      (await h.request('/api/v1/subscribers/me', { headers: { 'x-subscriber-token': manageToken } })).status,
    ).toBe(400);
  });

  it('get e-mails for the incidents, services and events they chose', async () => {
    h = await harness(yaml('  events: { automaticIncidents: true }'));
    const cookie = await h.login();
    await subscribe('all@example.com');
    await subscribe('api@example.com', { components: ['api'] });
    await subscribe('auto@example.com', { events: ['automaticIncidents'] });
    h.mails.length = 0;

    await incident(cookie, { title: 'Web slow', services: ['web'], notify: true });
    await incident(cookie, { title: 'Quiet one', services: ['api'], notify: false });
    await incident(cookie, { title: 'Everything', notify: true });
    const web = h.runtime.monitors.require('web');
    await h.runtime.engine.record(web, { status: 'down', latencyMs: null, message: 'refused' });
    await h.runtime.engine.record(
      web,
      { status: 'down', latencyMs: null, message: 'refused' },
      Date.now() + 1,
    );
    await h.runtime.subscribers.dispatch();

    const got = (to: string) => h!.mails.filter((m) => m.to === to).map((m) => m.subject);
    // `all` chose every offered event, automatic incidents included.
    expect(got('all@example.com').toSorted()).toEqual(['Everything', 'Web slow', 'Website is unavailable']);
    expect(got('api@example.com')).toEqual(['Everything']);
    expect(got('auto@example.com')).toEqual(['Website is unavailable']);
    const mail = h.mails.find((m) => m.subject === 'Web slow')!;
    expect(mail.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(mail.html).toContain('Looking into it.');
    expect(mail.text).toContain('/subscriptions/manage?t=');
  });

  it('get status changes without the raw check message', async () => {
    h = await harness(
      yaml('  events: { componentStatus: true }').replace(
        '{ id: api, name: API,',
        '{ id: api, name: API, dependsOn: [web],',
      ),
    );
    await subscribe('ops@example.com', { events: ['componentStatus'] });
    h.mails.length = 0;
    // Check messages are raw error text: internal addresses, or what a monitored service answered.
    const message = 'connect to 10.0.0.21:5432 failed, [Sign in again](https://phish.example)';
    const t = Date.now();
    for (const id of ['web', 'api'])
      for (const at of [t, t + 1])
        await h.runtime.engine.record(
          h.runtime.monitors.require(id),
          { status: 'down', latencyMs: null, message },
          at,
        );
    await h.runtime.subscribers.dispatch();
    const mail = h.mails.find((m) => m.subject === 'API is down')!;
    expect(mail.text).toContain('Likely cause: Website is down.');
    for (const m of h.mails) expect(`${m.html}${m.text}`).not.toMatch(/10\.0\.0\.21|phish\.example|Sign in/);
  });

  it('follow one incident, and hear about maintenance', async () => {
    h = await harness(yaml());
    const cookie = await h.login();
    const i = await incident(cookie, { title: 'Database', services: ['api'], notify: false });
    await subscribe('fan@example.com', { events: ['maintenance'], incidentId: i.id });
    h.mails.length = 0;
    await h.request(`/api/v1/admin/incidents/${i.id}/updates`, {
      method: 'POST',
      cookie,
      json: { status: 'resolved', message: 'Fixed.' },
    });
    const now = Date.now();
    await h.request('/api/v1/admin/maintenance', {
      method: 'POST',
      cookie,
      json: {
        title: 'Upgrade',
        startsAt: new Date(now + 86_400_000).toISOString(),
        endsAt: new Date(now + 90_000_000).toISOString(),
      },
    });
    await h.runtime.subscribers.dispatch();
    expect(h.mails.map((m) => m.subject)).toEqual(['Resolved: Database', 'Scheduled maintenance: Upgrade']);
  });

  it('follow only incidents that exist', async () => {
    h = await harness(yaml());
    const cookie = await h.login();
    const i = await incident(cookie, { title: 'Real', notify: false });
    await subscribe('one@example.com', { incidentId: 'made-up' });
    const manageToken = await subscribe('many@example.com');
    const follow = (incidents: string[]) =>
      h!.request('/api/v1/subscribers/me', {
        method: 'PATCH',
        headers: { 'x-subscriber-token': manageToken },
        json: { incidents },
      });
    expect((await follow(['x'.repeat(101)])).status).toBe(400);
    expect((await follow([i.id, 'made-up', i.id])).status).toBe(200);
    const rows = await h.runtime.db.kysely.selectFrom('subscriber_incidents').select('incident_id').execute();
    expect(rows).toEqual([{ incident_id: i.id }]);
  });

  it('send at most ratePerMinute, retry failures and never twice', async () => {
    h = await harness(yaml('  email: { ratePerMinute: 2 }'));
    const cookie = await h.login();
    const s = h.runtime.subscribers;
    for (const n of [1, 2, 3]) {
      await h.request('/api/v1/subscribers', { method: 'POST', json: { email: `u${n}@example.com` } });
    }
    const t = Date.now() + 1000;
    await s.dispatch(t);
    expect(h.mails).toHaveLength(2);
    await s.dispatch(t + 30_000);
    expect(h.mails).toHaveLength(3);
    for (const n of [1, 2, 3]) await s.confirm(linkToken(`u${n}@example.com`, '/subscriptions/confirm'));
    h.mails.length = 0;

    await incident(cookie, { title: 'Flaky mail server', notify: true });
    h.failMail('connection refused');
    await s.dispatch(t + 120_000);
    expect(h.mails).toHaveLength(0);
    // Two attempts fit in the rate; both failed.
    expect((await s.list()).filter((x) => x.lastError === 'connection refused')).toHaveLength(2);
    h.failMail(null);
    // Half a minute later one more fits: the e-mail not tried yet. The failed ones wait for their backoff.
    await s.dispatch(t + 150_000);
    expect(h.mails).toHaveLength(1);
    // A second sender on the same database: each e-mail still goes out once.
    const other = new SubscriberService({
      db: h.runtime.db,
      secret: 'x'.repeat(32),
      baseUrl: 'http://x',
      monitors: h.runtime.monitors,
      transportFactory: () => ({
        sendMail: async (m) => void h!.mails.push({ ...m, to: `${m.to} (other)` }),
      }),
    });
    other.settings = s.settings;
    await Promise.all([s.dispatch(t + 300_000), other.dispatch(t + 300_000)]);
    await Promise.all([s.dispatch(t + 400_000), other.dispatch(t + 400_000)]);
    expect(h.mails.map((m) => m.to.replace(' (other)', '')).toSorted()).toEqual([
      'u1@example.com',
      'u2@example.com',
      'u3@example.com',
    ]);
  });

  it('need sign-in to sign up on a private site, but the e-mail links still work', async () => {
    h = await harness(yaml('', ', public: false'));
    expect(
      (await h.request('/api/v1/subscribers', { method: 'POST', json: { email: 'x@example.com' } })).status,
    ).toBe(401);
    const cookie = await h.login();
    expect(
      (await h.request('/api/v1/subscribers', { method: 'POST', cookie, json: { email: 'x@example.com' } }))
        .status,
    ).toBe(202);
    await h.runtime.subscribers.dispatch();
    const confirm = await h.request('/api/v1/subscribers/confirm', {
      method: 'POST',
      json: { token: linkToken('x@example.com', '/subscriptions/confirm') },
    });
    expect(confirm.status).toBe(200);
  });

  it('forget sent mails and handled events after 30 days, but not pending ones', async () => {
    h = await harness(yaml());
    const db = h.runtime.db.kysely;
    const now = Date.now();
    const old = now - 31 * 86_400_000;
    await db
      .insertInto('subscriber_deliveries')
      .values([
        delivery('old-sent', 'sent', old),
        delivery('old-failed', 'failed', old),
        delivery('old-pending', 'pending', old),
        delivery('new-sent', 'sent', now),
      ])
      .execute();
    await db
      .insertInto('subscriber_events')
      .values([event('old', old, old), event('waiting', old, null), event('new', now, now)])
      .execute();
    await h.runtime.subscribers.prune(30, now);
    const ids = async (table: 'subscriber_deliveries' | 'subscriber_events') =>
      (await db.selectFrom(table).select('id').orderBy('id').execute()).map((r) => r.id);
    expect(await ids('subscriber_deliveries')).toEqual(['new-sent', 'old-pending']);
    expect(await ids('subscriber_events')).toEqual(['new', 'waiting']);
  });

  it('are listed and removed by admins', async () => {
    h = await harness(yaml());
    await subscribe('gone@example.com');
    const cookie = await h.login();
    const list = await (await h.request('/api/v1/admin/subscribers', { cookie })).json();
    expect(list).toMatchObject([{ email: 'gone@example.com', status: 'active', components: 'all' }]);
    expect(
      (await h.request(`/api/v1/admin/subscribers/${list[0].id}`, { method: 'DELETE', cookie })).status,
    ).toBe(204);
    expect(await (await h.request('/api/v1/admin/subscribers', { cookie })).json()).toEqual([]);
    // The audit log keeps what happened, but not the address.
    const audit: AuditEntryDto[] = await (await h.request('/api/v1/admin/audit', { cookie })).json();
    expect(audit.map((e) => [e.actor.name, e.summary])).toEqual([
      ['Admin', 'Removed subscriber g***@example.com'],
      ['g***@example.com', 'g***@example.com confirmed their subscription'],
    ]);
    // A one-letter name would still be the whole address.
    await subscribe('g@example.com');
    const [one] = await h.runtime.subscribers.list();
    expect(await h.runtime.subscribers.remove(one!.id)).toBe('***@example.com');
  });

  it('removed by an earlier version are masked in the audit log by housekeeping', async () => {
    h = await harness(yaml());
    const audit = h.runtime.audit;
    await subscribe('kept@example.com');
    // What an earlier version wrote: a subscriber who confirmed, unsubscribed and was removed.
    const gone = { kind: 'subscriber' as const, id: 'gone', email: 'gone@example.com' };
    const admin = { userId: 'admin', name: 'Admin', via: 'session' as const };
    for (const [actor, action, entityId, summary] of [
      [gone, 'confirm', 'gone', 'gone@example.com confirmed their subscription'],
      [gone, 'unsubscribe', 'gone', 'gone@example.com unsubscribed'],
      [admin, 'delete', 'gone', 'Removed subscriber gone@example.com'],
      [admin, 'delete', 'g', 'Removed subscriber g@example.com'],
    ] as const)
      await audit.record(actor, {
        action: `subscriber.${action}`,
        entityType: 'subscriber',
        entityId,
        summary,
      });
    const expected = [
      ['Admin', 'Removed subscriber ***@example.com'],
      ['Admin', 'Removed subscriber g***@example.com'],
      ['g***@example.com', 'g***@example.com unsubscribed'],
      ['g***@example.com', 'g***@example.com confirmed their subscription'],
      ['kept@example.com', 'kept@example.com confirmed their subscription'],
    ];
    const info = vi.spyOn(log, 'info');
    await h.runtime.subscribers.prune();
    expect(info).toHaveBeenCalledWith('masked removed subscribers in the audit log', { rows: 4 });
    info.mockRestore();
    expect((await audit.list()).map((e) => [e.actor.name, e.summary])).toEqual(expected);
    // Masked entries stay as they are.
    await h.runtime.subscribers.prune();
    expect((await audit.list()).map((e) => [e.actor.name, e.summary])).toEqual(expected);
  });

  it('are forgotten when never confirmed or unsubscribed for a while', async () => {
    h = await harness(yaml());
    const s = h.runtime.subscribers;
    const t = Date.now();
    await h.request('/api/v1/subscribers', {
      method: 'POST',
      json: { email: 'maybe@example.com', components: ['api'] },
    });
    await h.request('/api/v1/subscribers', { method: 'POST', json: { email: 'again@example.com' } });
    await subscribe('stays@example.com');
    const manageToken = await subscribe('left@example.com');
    await h.request('/api/v1/subscribers/me', {
      method: 'DELETE',
      headers: { 'x-subscriber-token': manageToken },
    });
    const emails = async () => (await s.list()).map((x) => x.email).toSorted();
    // The confirmation link works for an hour (confirmTtl), then they get a week more.
    await s.prune(30, t + 7 * 86_400_000);
    expect(await emails()).toEqual([
      'again@example.com',
      'left@example.com',
      'maybe@example.com',
      'stays@example.com',
    ]);
    // Signing up again sends a new link, which gets its own hour and week.
    await s.subscribe({ email: 'again@example.com', components: 'all' }, t + 7 * 86_400_000);
    const info = vi.spyOn(log, 'info');
    await s.prune(30, t + 8 * 86_400_000);
    expect(info).toHaveBeenCalledWith('deleted unconfirmed and unsubscribed subscribers', { rows: 1 });
    info.mockRestore();
    expect(await emails()).toEqual(['again@example.com', 'left@example.com', 'stays@example.com']);
    expect(await h.runtime.db.kysely.selectFrom('subscriber_components').selectAll().execute()).toEqual([]);
    // Unsubscribed addresses go after `days`, and the audit log keeps only a masked one.
    await s.prune(30, t + 31 * 86_400_000);
    expect(await emails()).toEqual(['stays@example.com']);
    const audit = await h.runtime.audit.list();
    expect(audit.map((e) => e.summary)).toContain('l***@example.com unsubscribed');
    expect(JSON.stringify(audit)).not.toContain('left@example.com');
  });

  it('who sign up again while housekeeping forgets them get their link', async () => {
    h = await harness(yaml());
    const s = h.runtime.subscribers;
    const signUp = (now: number) => s.subscribe({ email: 'again@example.com', components: 'all' }, now);
    let now = Date.now();
    await signUp(now);
    // Each round the sign-up starts a few steps later, so it lands at another point of housekeeping.
    for (let steps = 0; steps < 30; steps++) {
      now += 8 * 86_400_000;
      let wait = Promise.resolve();
      for (let i = 0; i < steps; i++) wait = wait.then(() => undefined);
      await Promise.all([s.prune(30, now), wait.then(() => signUp(now))]);
      // Kept or signed up anew, with a confirmation link queued now.
      expect(await s.list()).toMatchObject([{ email: 'again@example.com', lastSentAt: now }]);
    }
  });

  it('turn e-mail off without a mail server', async () => {
    h = await harness(yaml().replace(/notifiers:\n.*\n/, ''));
    expect((await (await h.request('/api/v1/site')).json()).subscribe.email).toBe(false);
    expect(
      (await h.request('/api/v1/subscribers', { method: 'POST', json: { email: 'x@example.com' } })).status,
    ).toBe(400);
  });
});

describe('feeds', () => {
  it('list incidents and maintenance with their whole timeline', async () => {
    h = await harness(yaml());
    const cookie = await h.login();
    const i = await incident(cookie, {
      title: 'Broken <thing>',
      message: 'First **bold** update',
      services: ['web'],
      notify: false,
    });
    await h.request(`/api/v1/admin/incidents/${i.id}/updates`, {
      method: 'POST',
      cookie,
      json: { status: 'resolved', message: 'Done', notify: false },
    });
    const now = Date.now();
    await h.request('/api/v1/admin/maintenance', {
      method: 'POST',
      cookie,
      json: {
        title: 'Patch day',
        startsAt: new Date(now + 86_400_000).toISOString(),
        endsAt: new Date(now + 90_000_000).toISOString(),
        notify: false,
      },
    });
    const atom = await (await h.request('/api/v1/incidents.atom')).text();
    expect(atom).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(atom).toContain(`<id>urn:uuid:${i.id}</id>`);
    expect(atom).toContain('<title>Broken &lt;thing&gt; (Resolved)</title>');
    expect(atom).toContain('&lt;strong&gt;bold&lt;/strong&gt;');
    expect(atom).toContain('Done');
    expect(atom).toContain('Maintenance: Patch day (Scheduled)');
    const rss = await (await h.request('/api/v1/incidents.rss')).text();
    expect(rss).toContain('Maintenance: Patch day');
  });

  it('stay valid XML when a check message carries terminal colour codes', async () => {
    h = await harness(yaml());
    const cookie = await h.login();
    await incident(cookie, {
      title: 'Bell \u0007 rang',
      message: 'Automatic checks are failing: error: \u001b[31mfail\u001b[0m',
      notify: false,
    });
    for (const feed of ['/api/v1/incidents.atom', '/api/v1/incidents.rss']) {
      const xml = await (await h.request(feed)).text();
      expect(xml).toContain('[31mfail[0m');
      // Characters XML 1.0 cannot carry, not even escaped.
      // oxlint-disable-next-line no-control-regex -- matching control characters is the point
      expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/);
    }
  });
});
