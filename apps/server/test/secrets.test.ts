import type { AdminMonitor, MonitorSpec, ServiceDetail } from '@heartline/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { interpretPluginOutput } from '../src/checks/plugins.ts';
import { SECRET_MASK } from '../src/services/monitors.ts';
import { parsePush } from '../src/services/push.ts';
import { ADMIN, type Harness, harness } from './helpers.ts';

/** Every credential the config below carries; none of them may reach a visitor or viewer. */
const SECRETS = [
  'hunter2',
  'QUERY-SECRET',
  'HEADER-SECRET',
  'AUTHKEY-SECRET',
  'BODY-SECRET',
  'PROBE-SECRET',
  'RELEASE-SECRET',
  'ARG-SECRET',
  'DSN-SECRET',
  'FEED-SECRET',
  'PARAM-SECRET',
  'SIG-SECRET',
  'CODE-SECRET',
  'FRAGMENT-SECRET',
  'FUNCTIONS-SECRET',
  'ARGKEY-SECRET',
  'REPLICA-SECRET',
];
const VIEWER = { email: 'viewer@test.local', password: 'viewer-password-123' };

const CONFIG = `
site: { title: Test status, timezone: UTC }
groups:
  - name: Core
    monitors:
      - id: web
        name: Website
        type: http
        url: "http://ops:hunter2@127.0.0.1:1/health?apikey=QUERY-SECRET&format=json&key=PARAM-SECRET&X-Amz-Signature=SIG-SECRET&code=CODE-SECRET#access_token=FRAGMENT-SECRET"
        method: POST
        headers: { Authorization: Bearer HEADER-SECRET, X-Auth-Key: AUTHKEY-SECRET, X-Functions-Key: FUNCTIONS-SECRET, X-Author: bob, Accept: application/json }
        body: '{"user":"mon","password":"BODY-SECRET"}'
        software:
          product: myapp
          track: false
          version: { headers: { X-Api-Key: PROBE-SECRET } }
          releases: { github: acme/myapp, headers: { Authorization: token RELEASE-SECRET } }
      - id: queue
        name: Queue
        type: plugin
        plugin: echo-json
        args: { status: up, bearer_token: ARG-SECRET, dsn: "postgres://mon:DSN-SECRET@db.internal/app?sslmode=require", oauth_url: "https://login.example/authorize", key: ARGKEY-SECRET, replicas: "mongodb://mon:REPLICA-SECRET@db1:27017,db2:27017/app?replicaSet=rs" }
      - { id: feed, name: Vendor, type: provider, provider: feed, url: "https://status.example/feed.xml?token=FEED-SECRET" }
auth:
  users:
    - { email: ${ADMIN.email}, name: Admin, password: ${ADMIN.password}, role: admin }
    - { email: ${VIEWER.email}, name: Viewer, password: ${VIEWER.password}, role: viewer }
`;

let h: Harness;
beforeEach(async () => {
  h = await harness(CONFIG);
});
afterEach(async () => {
  await h.close();
});

describe('monitor secrets', () => {
  it('shows visitors where a check goes without its credentials', async () => {
    const web = (await (await h.request('/api/v1/services/web')).json()) as ServiceDetail;
    expect(web.target).toBe('http://127.0.0.1:1/health');
    // Plugin args are free-form (`conninfo: "host=db password=…"`, a key under any name): the plugin only.
    const queue = (await (await h.request('/api/v1/services/queue')).json()) as ServiceDetail;
    expect(queue.target).toBe('echo-json');
    const feed = (await (await h.request('/api/v1/services/feed')).json()) as ServiceDetail;
    expect(feed.target).toBe('https://status.example/feed.xml');
    for (const s of SECRETS) expect(JSON.stringify([web, queue, feed])).not.toContain(s);

    // Signed-in users see the args, without those named like credentials.
    const cookie = await h.login(VIEWER.email, VIEWER.password);
    const signedIn = (await (await h.request('/api/v1/services/queue', { cookie })).json()) as ServiceDetail;
    expect(signedIn.target).toBe(
      'echo-json status=up dsn=postgres://db.internal/app oauth_url=https://login.example/authorize replicas=mongodb://db1:27017,db2:27017/app',
    );
    for (const s of SECRETS) expect(signedIn.target).not.toContain(s);
  });

  it('keeps URL credentials out of check messages', async () => {
    // fetch refuses URLs with user info, and its error repeats the whole URL.
    const outcome = await h.runtime.scheduler.runNow(h.runtime.monitors.require('web'));
    expect(outcome?.message).toContain('includes credentials: http://127.0.0.1:1/health');
    for (const s of SECRETS) expect(outcome?.message).not.toContain(s);

    // Plugins and pushes report their own text, such as the same fetch error.
    const error = 'fetch failed (https://ops:hunter2@api.internal/v1?apikey=QUERY-SECRET).';
    const shown = 'fetch failed (https://api.internal/v1).';
    expect(interpretPluginOutput(1, JSON.stringify({ status: 'down', message: error }), '', 5).message).toBe(
      shown,
    );
    expect(interpretPluginOutput(1, '', error, 5).message).toBe(shown);
    expect(parsePush({ status: 'down', msg: error }, null).message).toBe(shown);
    // Quoted in backticks, or with a port `URL` refuses.
    const quoted = 'GET `https://ops:hunter2@api.internal/v1?apikey=QUERY-SECRET` failed';
    expect(parsePush({ status: 'down', msg: quoted }, null).message).toBe(
      'GET `https://api.internal/v1` failed',
    );
    const badPort = 'bad port in http://ops:hunter2@api.internal:99999/v1?apikey=QUERY-SECRET';
    expect(parsePush({ status: 'down', msg: badPort }, null).message).toBe(
      'bad port in http://api.internal:99999/v1',
    );
  });

  it('reads long check output in linear time', () => {
    // Plugins and push senders choose the text; a long run of letters and digits must not stall the server.
    const long = '0123456789abcdef'.repeat(6_250);
    const start = performance.now();
    expect(parsePush({ status: 'down', msg: long }, null).message).toBe(long.slice(0, 500));
    expect(interpretPluginOutput(1, long, '', 5).message).toBe(long.slice(0, 500));
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('shows raw check messages to signed-in users only', async () => {
    const outcome = await h.runtime.scheduler.runNow(h.runtime.monitors.require('web'));
    expect(outcome?.message).toBeTruthy();
    const anonymous = (await (await h.request('/api/v1/services/web')).json()) as ServiceDetail;
    expect(anonymous.checks.map((c) => [c.status, c.message])).toEqual([['down', null]]);
    const cookie = await h.login();
    const signedIn = (await (await h.request('/api/v1/services/web', { cookie })).json()) as ServiceDetail;
    expect(signedIn.checks[0]?.message).toBe(outcome?.message);
  });

  it('masks credentials in monitor specs, also for viewers', async () => {
    const viewer = await h.login(VIEWER.email, VIEWER.password);
    const list = (await (
      await h.request('/api/v1/admin/monitors', { cookie: viewer })
    ).json()) as AdminMonitor[];
    for (const s of SECRETS) expect(JSON.stringify(list)).not.toContain(s);
    const web = list.find((m) => m.id === 'web')?.spec as Extract<MonitorSpec, { type: 'http' }>;
    expect(web.url).toBe(
      `http://ops:${SECRET_MASK}@127.0.0.1:1/health?apikey=${SECRET_MASK}&format=json&key=${SECRET_MASK}` +
        `&X-Amz-Signature=${SECRET_MASK}&code=${SECRET_MASK}#access_token=${SECRET_MASK}`,
    );
    expect(web.headers).toEqual({
      Authorization: SECRET_MASK,
      'X-Auth-Key': SECRET_MASK,
      'X-Functions-Key': SECRET_MASK,
      'X-Author': 'bob',
      Accept: 'application/json',
    });
    expect(web.body).toBe(SECRET_MASK);
    expect(web.software?.version?.headers).toEqual({ 'X-Api-Key': SECRET_MASK });
    expect(web.software?.releases?.headers).toEqual({ Authorization: SECRET_MASK });
    const queue = list.find((m) => m.id === 'queue')?.spec as Extract<MonitorSpec, { type: 'plugin' }>;
    expect(queue.args).toEqual({
      status: 'up',
      bearer_token: SECRET_MASK,
      dsn: `postgres://mon:${SECRET_MASK}@db.internal/app?sslmode=require`,
      oauth_url: 'https://login.example/authorize',
      key: SECRET_MASK,
      // `URL` cannot parse connection strings with several hosts; their password is masked all the same.
      replicas: `mongodb://mon:${SECRET_MASK}@db1:27017,db2:27017/app?replicaSet=rs`,
    });
  });

  it('refuses a masked secret in a new monitor', async () => {
    // A spec copied from the API comes with masks; there is no stored secret to put back.
    const cookie = await h.login();
    const spec = { id: 'copy', name: 'Copy', type: 'http', url: 'http://127.0.0.1:1/' };
    const res = await h.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: { group: 'X', spec: { ...spec, headers: { Authorization: SECRET_MASK } } },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('headers.Authorization is required');
    expect(h.runtime.monitors.get('copy')).toBeUndefined();
  });

  it('keeps masked secrets when an admin saves a monitor', async () => {
    const cookie = await h.login();
    const spec = {
      id: 'ui',
      name: 'UI',
      type: 'http',
      url: 'http://127.0.0.1:1/h?token=URL-SECRET',
      method: 'POST',
      headers: { Authorization: 'Bearer HDR-SECRET', Accept: 'text/plain' },
      body: 'password=BODY-SECRET',
    };
    const created = await h.request('/api/v1/admin/monitors', {
      method: 'POST',
      cookie,
      json: { group: 'X', spec },
    });
    expect(created.status).toBe(201);
    const shown = ((await created.json()) as AdminMonitor).spec as Extract<MonitorSpec, { type: 'http' }>;
    expect(JSON.stringify(shown)).not.toMatch(/URL-SECRET|HDR-SECRET|BODY-SECRET/);

    const put = (s: unknown) =>
      h.request('/api/v1/admin/monitors/ui', { method: 'PUT', cookie, json: { group: 'X', spec: s } });
    expect((await put({ ...shown, name: 'UI 2' })).status).toBe(200);
    expect(h.runtime.monitors.require('ui').spec).toMatchObject({ ...spec, name: 'UI 2' });

    // A mask with nothing stored behind it, or a masked URL that was edited, needs the secret again.
    const unknown = await put({ ...shown, headers: { ...shown.headers, 'X-Token': SECRET_MASK } });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toContain('headers.X-Token');
    const moved = await put({ ...shown, url: `http://127.0.0.1:2/h?token=${SECRET_MASK}` });
    expect(moved.status).toBe(400);
    expect((await moved.json()).error).toContain('url');
    expect(h.runtime.monitors.require('ui').spec).toMatchObject({ ...spec, name: 'UI 2' });
  });

  it('keeps credentials out of the audit log', async () => {
    const cookie = await h.login();
    const spec = {
      id: 'ui',
      name: 'UI',
      type: 'http',
      url: 'https://api.example/h?access_token=URL-SECRET',
      method: 'POST',
      headers: { 'X-Auth': 'HDR-SECRET' },
      // Kept for the whole retention period, so bodies are left out whatever their fields are named.
      body: '{"user":"mon","pw":"hunter2-body"}',
    };
    const json = { group: 'X', spec };
    expect((await h.request('/api/v1/admin/monitors', { method: 'POST', cookie, json })).status).toBe(201);
    expect((await h.request('/api/v1/admin/monitors/ui', { method: 'PUT', cookie, json })).status).toBe(200);
    const entries = await (await h.request('/api/v1/admin/audit?entityType=monitor', { cookie })).json();
    expect(entries.map((e: { action: string }) => e.action)).toEqual(['monitor.update', 'monitor.create']);
    expect(JSON.stringify(entries)).not.toMatch(/URL-SECRET|HDR-SECRET|hunter2-body/);
    expect(entries[0].detail.spec.url).toBe(`https://api.example/h?access_token=${SECRET_MASK}`);
    expect(entries.map((e: { detail: { spec: { body: string } } }) => e.detail.spec.body)).toEqual([
      SECRET_MASK,
      SECRET_MASK,
    ]);
  });
});
