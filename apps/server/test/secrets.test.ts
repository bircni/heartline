import type { ServiceDetail } from '@heartline/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, type Harness, harness } from './helpers.ts';

/** Every credential the config below carries; none of them may reach a visitor. */
const SECRETS = ['hunter2', 'QUERY-SECRET', 'ARG-SECRET', 'DSN-SECRET', 'FEED-SECRET'];

const CONFIG = `
site: { title: Test status, timezone: UTC }
groups:
  - name: Core
    monitors:
      - id: web
        name: Website
        type: http
        url: "http://ops:hunter2@127.0.0.1:1/health?apikey=QUERY-SECRET&format=json#top"
      - id: queue
        name: Queue
        type: plugin
        plugin: echo-json
        args: { status: up, bearer_token: ARG-SECRET, dsn: "postgres://mon:DSN-SECRET@db.internal/app?sslmode=require" }
      - { id: feed, name: Vendor, type: provider, provider: feed, url: "https://status.example/feed.xml?token=FEED-SECRET" }
auth:
  users:
    - { email: ${ADMIN.email}, name: Admin, password: ${ADMIN.password}, role: admin }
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
    const queue = (await (await h.request('/api/v1/services/queue')).json()) as ServiceDetail;
    expect(queue.target).toBe('echo-json status=up dsn=postgres://db.internal/app');
    const feed = (await (await h.request('/api/v1/services/feed')).json()) as ServiceDetail;
    expect(feed.target).toBe('https://status.example/feed.xml');
    for (const s of SECRETS) expect(JSON.stringify([web, queue, feed])).not.toContain(s);
  });

  it('shows raw check messages to signed-in users only', async () => {
    // fetch refuses URLs with user info, and its error repeats the whole URL.
    const outcome = await h.runtime.scheduler.runNow(h.runtime.monitors.require('web'));
    expect(outcome?.message).toContain('hunter2');
    const anonymous = (await (await h.request('/api/v1/services/web')).json()) as ServiceDetail;
    expect(anonymous.checks.map((c) => [c.status, c.message])).toEqual([['down', null]]);
    const cookie = await h.login();
    const signedIn = (await (await h.request('/api/v1/services/web', { cookie })).json()) as ServiceDetail;
    expect(signedIn.checks[0]?.message).toBe(outcome?.message);
  });
});
