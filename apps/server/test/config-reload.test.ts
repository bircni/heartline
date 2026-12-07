import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config/load.ts';
import { log } from '../src/util/log.ts';
import { BASE_CONFIG, type Harness, harness } from './helpers.ts';

let h: Harness | null = null;
let dir: string | null = null;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await h?.close();
  h = null;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

const titled = (title: string, yaml = BASE_CONFIG) => yaml.replace('title: Test status', `title: ${title}`);
const withoutApi = BASE_CONFIG.replace(/ {6}- \{ id: api.*\n/, '');
const title = () => h!.runtime.config().site.title;
const ids = () => h!.runtime.monitors.list().map((m) => m.id);
const until = (fn: () => boolean) =>
  vi.waitFor(() => expect(fn()).toBe(true), { timeout: 10_000, interval: 50 });

/** Runs heartline on a status.yaml in a temporary directory. */
async function start(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'heartline-reload-'));
  const path = join(dir, 'status.yaml');
  await writeFile(path, BASE_CONFIG);
  h = await harness(BASE_CONFIG, { env: { configPath: path } });
  await h.runtime.start();
  return path;
}

/** Saves like most editors and ConfigMap updates: a new file renamed over the old one. */
async function replace(path: string, text: string): Promise<void> {
  await writeFile(`${path}.new`, text);
  await rename(`${path}.new`, path);
}

describe('status.yaml reload', () => {
  it('follows every change, also after the file was replaced', async () => {
    const path = await start();
    await replace(path, titled('Second'));
    await until(() => title() === 'Second');
    await replace(path, titled('Third'));
    await until(() => title() === 'Third');
    await writeFile(path, titled('Fourth'));
    await until(() => title() === 'Fourth');
    expect(h!.runtime.site().title).toBe('Fourth');
  });

  it('keeps the running config while the file is invalid', async () => {
    const path = await start();
    const error = vi.spyOn(log, 'error');
    await replace(path, titled('Second').replace('timezone: UTC', 'timezone: Europe/Berln'));
    await until(() => error.mock.calls.some(([msg]) => msg.includes('status.yaml is invalid')));
    expect(title()).toBe('Test status');
    await replace(path, titled('Fixed'));
    await until(() => title() === 'Fixed');
  });

  it('ignores a file that is empty for a moment, or holds only comments', async () => {
    const path = await start();
    const error = vi.spyOn(log, 'error');
    for (const empty of ['', '# filled in by the deploy step\n---\n']) {
      error.mockClear();
      await writeFile(path, empty);
      await until(() => error.mock.calls.some(([, fields]) => fields?.error === 'status.yaml is empty'));
      expect(ids()).toEqual(['web', 'api']);
    }
    await writeFile(path, titled('Back'));
    await until(() => title() === 'Back');
  });

  it('tries a config that failed to apply again', async () => {
    const path = await start();
    const error = vi.spyOn(log, 'error');
    vi.spyOn(h!.runtime.monitors, 'reconcile').mockRejectedValueOnce(new Error('database is gone'));
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    await replace(path, withoutApi);
    await until(() => error.mock.calls.some(([msg]) => msg.includes('applying status.yaml failed')));
    expect(ids()).toEqual(['web', 'api']);
    vi.setSystemTime(Date.now() + 61_000);
    await until(() => ids().join() === 'web');
  });

  it('applies the old file again after a change that failed is undone', async () => {
    const path = await start();
    const error = vi.spyOn(log, 'error');
    vi.spyOn(h!.runtime.monitors, 'reconcile').mockRejectedValueOnce(new Error('database is gone'));
    await replace(path, titled('Second'));
    await until(() => error.mock.calls.some(([msg]) => msg.includes('applying status.yaml failed')));
    // The settings before the failed step are in place already.
    expect(title()).toBe('Second');
    await replace(path, BASE_CONFIG);
    await until(() => title() === 'Test status');
  });

  it('waits until a file that is being written stops changing', async () => {
    const path = await start();
    const reconcile = vi.spyOn(h!.runtime.monitors, 'reconcile');
    // Part of the file is written, and to every read in the next poll it changed a moment ago.
    await writeFile(path, withoutApi);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((await stat(path)).mtimeMs + 100);
    await new Promise((r) => setTimeout(r, 2_500));
    vi.useRealTimers();
    expect(reconcile).not.toHaveBeenCalled();
    await writeFile(path, titled('Written'));
    await until(() => title() === 'Written');
    // The title is set as an apply starts; the monitors follow a moment later.
    await until(() => reconcile.mock.calls.length > 0);
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it('names settings that need a restart in the audit log', async () => {
    const path = await start();
    const moved = BASE_CONFIG.replace(
      'timezone: UTC',
      'timezone: UTC, baseUrl: "https://status.example.org"',
    );
    await replace(path, moved);
    const reloads = async () =>
      (await h!.runtime.audit.list({ limit: 10 }))
        .filter((e) => e.action === 'config.reload')
        .map((e) => [e.summary, e.detail]);
    await vi.waitFor(async () => expect(await reloads()).toHaveLength(1), { timeout: 10_000, interval: 50 });
    expect(await reloads()).toEqual([
      ['Reloaded status.yaml; restart to apply site.baseUrl', { restartRequired: ['site.baseUrl'] }],
    ]);
  });

  it('applies one config at a time', async () => {
    h = await harness();
    const plugins = h.runtime.plugins;
    const load = plugins.load.bind(plugins);
    // The first apply stalls; the second must not overtake it.
    vi.spyOn(plugins, 'load').mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 200));
      await load();
    });
    await Promise.all([
      h.runtime.applyConfig(parseConfig(titled('First'), {})),
      h.runtime.applyConfig(parseConfig(titled('Second', withoutApi), {})),
    ]);
    expect(title()).toBe('Second');
    expect(ids()).toEqual(['web']);
  });
});
