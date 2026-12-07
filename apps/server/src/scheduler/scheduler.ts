import type pg from 'pg';
import { runCheck } from '../checks/index.ts';
import type { PluginRegistry } from '../checks/plugins.ts';
import type { CheckOutcome } from '../checks/types.ts';
import type { Db } from '../db/index.ts';
import type { PushService } from '../services/push.ts';
import type { LoadedMonitor, MonitorService } from '../services/monitors.ts';
import type { StatusEngine } from '../status/engine.ts';
import { log } from '../util/log.ts';
import { dayKey } from '@heartline/shared';

const LOCK_KEY = 7_271_337;

/** The longest delay a Node timer can wait; a longer one fires after 1 ms. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** How often a monitor runs: its interval, but push monitors are watched at least every minute. */
export function periodOf(m: LoadedMonitor): number {
  const period = m.spec.type === 'push' ? Math.min(m.spec.interval, 60_000) : m.spec.interval;
  // Monitors saved before intervals had a minimum may run every few milliseconds, or in a busy loop.
  return Math.min(Math.max(period, 1000), MAX_DELAY_MS);
}

/**
 * Runs every active monitor on its interval. With Postgres, only the replica holding an advisory
 * lock runs checks, so several replicas can serve the API without double-checking.
 */
export class Scheduler {
  #db: Db;
  #monitors: MonitorService;
  #plugins: PluginRegistry;
  #engine: StatusEngine;
  #timers = new Map<string, NodeJS.Timeout>();
  #specs = new Map<string, string>();
  #running = new Set<string>();
  #leader = false;
  #lockClient: pg.PoolClient | null = null;
  #electionTimer: NodeJS.Timeout | null = null;
  #housekeepingTimer: NodeJS.Timeout | null = null;
  #stopped = true;
  #abort = new AbortController();
  #inFlight = new Set<Promise<unknown>>();
  retentionDays = 30;
  /** Extra leader-only cleanup run with housekeeping, e.g. pruning the audit log. */
  housekeepingTasks: { name: string; run: (now: number) => Promise<void> }[] = [];
  /** Watches push monitors for missing heartbeats. */
  push: PushService | null = null;
  /** Called after every recorded check (version tracking). Errors are logged, never propagated. */
  onOutcome: ((monitor: LoadedMonitor, outcome: CheckOutcome) => Promise<void>) | null = null;

  constructor(db: Db, monitors: MonitorService, plugins: PluginRegistry, engine: StatusEngine) {
    this.#db = db;
    this.#monitors = monitors;
    this.#plugins = plugins;
    this.#engine = engine;
    monitors.onChange(() => this.#sync());
  }

  get isLeader(): boolean {
    return this.#leader;
  }

  async start(): Promise<void> {
    this.#stopped = false;
    this.#abort = new AbortController();
    await this.#elect();
    this.#electionTimer = setInterval(() => void this.#elect(), 15_000);
    this.#housekeepingTimer = setInterval(() => void this.housekeeping(), 10 * 60_000);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#abort.abort();
    if (this.#electionTimer) clearInterval(this.#electionTimer);
    if (this.#housekeepingTimer) clearInterval(this.#housekeepingTimer);
    this.#clearAll();
    // Let running checks and housekeeping finish before the database is closed.
    await Promise.allSettled(this.#inFlight);
    // Cleared first, so a connection that drops during the unlock is released here and not twice.
    const client = this.#lockClient;
    this.#lockClient = null;
    if (client) {
      try {
        await client.query('select pg_advisory_unlock($1)', [LOCK_KEY]);
        client.release();
      } catch {
        // The connection is gone; do not hand it back to the pool.
        client.release(true);
      }
    }
    this.#leader = false;
  }

  async #elect(): Promise<void> {
    if (this.#stopped) return;
    if (!this.#db.pool) {
      if (!this.#leader) this.#becomeLeader();
      return;
    }
    const held = this.#lockClient;
    if (this.#leader && held) {
      try {
        await held.query('select 1');
        return;
      } catch (error) {
        this.#lostLock(held, error);
      }
    }
    let client: pg.PoolClient | undefined;
    let locked = false;
    try {
      client = await this.#db.pool.connect();
      const res = await client.query<{ locked: boolean }>('select pg_try_advisory_lock($1) as locked', [
        LOCK_KEY,
      ]);
      locked = Boolean(res.rows[0]?.locked);
    } catch (error) {
      client?.release(true);
      log.warn('scheduler election failed', { error });
      return;
    }
    if (!locked) {
      client.release();
      return;
    }
    const lockClient = client;
    // The lock ends with its session. Without a listener, pg's 'error' event for a dropped connection
    // would end the process; with one, leadership ends right away instead of at the next heartbeat.
    lockClient.on('error', (error) => this.#lostLock(lockClient, error));
    this.#lockClient = lockClient;
    this.#becomeLeader();
    // Should this host vanish without closing the connection, Postgres only ends the session, and frees
    // the lock for another replica, once TCP keepalives give up: after about two hours by default.
    try {
      await lockClient.query(
        'set tcp_keepalives_idle = 30; set tcp_keepalives_interval = 10; set tcp_keepalives_count = 3',
      );
      // Keepalives probe only an idle connection, not one whose last reply was never acknowledged. Separate,
      // so the keepalives stay on with Postgres before 12, which does not know this setting.
      await lockClient.query('set tcp_user_timeout = 60000');
    } catch (error) {
      log.warn('could not shorten keepalives on the scheduler lock connection', { error });
    }
  }

  /** Stops running checks once the session that holds the lock has failed; the next election starts over. */
  #lostLock(client: pg.PoolClient, error: unknown): void {
    if (this.#lockClient !== client) return;
    log.warn('lost scheduler leadership (lock connection failed)', { error });
    this.#lockClient = null;
    this.#leader = false;
    this.#clearAll();
    client.release(true);
  }

  #becomeLeader(): void {
    this.#leader = true;
    log.info('this instance runs the checks', { monitors: this.#monitors.list().length });
    this.#sync();
    void this.housekeeping();
  }

  #clearAll(): void {
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
    this.#specs.clear();
  }

  /** Reconciles timers with the current monitor list; unchanged monitors keep their rhythm. */
  #sync(): void {
    if (!this.#leader || this.#stopped) return;
    const active = new Map(
      this.#monitors
        .list()
        // Webhook-style push monitors keep their last pushed status; nothing to watch.
        .filter((m) => !m.paused && !(m.spec.type === 'push' && !m.spec.heartbeat))
        .map((m) => [m.id, m]),
    );
    for (const [id, timer] of this.#timers) {
      const m = active.get(id);
      if (!m || this.#specs.get(id) !== JSON.stringify(m.spec)) {
        clearTimeout(timer);
        this.#timers.delete(id);
        this.#specs.delete(id);
      }
    }
    for (const m of active.values()) {
      if (this.#timers.has(m.id)) continue;
      this.#specs.set(m.id, JSON.stringify(m.spec));
      // Spread first checks over a few seconds so a restart does not fire everything at once.
      this.#schedule(m, Math.floor(Math.random() * Math.min(5_000, m.spec.interval)));
    }
  }

  #schedule(monitor: LoadedMonitor, delay: number): void {
    const timer = setTimeout(async () => {
      const current = this.#monitors.get(monitor.id);
      if (!current || current.paused || !this.#leader) return;
      // A failure is logged; the next check comes all the same.
      await this.runNow(current).catch(() => {});
      if (this.#timers.get(monitor.id) === timer) this.#schedule(current, periodOf(current));
    }, delay);
    timer.unref();
    this.#timers.set(monitor.id, timer);
  }

  /**
   * Runs one check immediately and records it; the result of a monitor that is paused or deleted by the time
   * the check ends is only returned. Concurrent runs of the same monitor are skipped (null).
   */
  runNow(monitor: LoadedMonitor): Promise<CheckOutcome | null> {
    return this.#track(this.#runNow(monitor));
  }

  #track<T>(promise: Promise<T>): Promise<T> {
    this.#inFlight.add(promise);
    void promise.finally(() => this.#inFlight.delete(promise)).catch(() => {});
    return promise;
  }

  async #runNow(monitor: LoadedMonitor): Promise<CheckOutcome | null> {
    if (this.#running.has(monitor.id)) return null;
    this.#running.add(monitor.id);
    try {
      if (monitor.spec.type === 'push') {
        if (!this.push) return null;
        const { outcome, record } = await this.push.watchdog(monitor);
        if (record && this.#checked(monitor.id)) await this.#engine.record(monitor, outcome);
        return outcome;
      }
      const outcome = await runCheck(monitor.spec, this.#plugins, this.#abort.signal);
      if (this.#abort.signal.aborted || !this.#checked(monitor.id)) return outcome;
      await this.#record(monitor, outcome);
      return outcome;
    } catch (error) {
      // Not null, which says a check is already running: Check now should show the error.
      log.error('check failed unexpectedly', { service: monitor.id, error });
      throw error;
    } finally {
      this.#running.delete(monitor.id);
    }
  }

  /** Whether a monitor still exists and is not paused; a check can take long enough for either to change. */
  #checked(id: string): boolean {
    const current = this.#monitors.get(id);
    return Boolean(current && !current.paused);
  }

  async #record(monitor: LoadedMonitor, outcome: CheckOutcome, at?: number): Promise<void> {
    await this.#engine.record(monitor, outcome, at);
    if (this.onOutcome) {
      try {
        await this.onOutcome(monitor, outcome);
      } catch (error) {
        log.error('post-check hook failed', { service: monitor.id, error });
      }
    }
  }

  /** Records a result the service pushed itself; works on every replica, not only the leader. */
  ingest(monitor: LoadedMonitor, outcome: CheckOutcome, at = Date.now()): Promise<void> {
    return this.#track(this.#record(monitor, outcome, at));
  }

  housekeeping(now = Date.now()): Promise<void> {
    return this.#track(this.#housekeeping(now));
  }

  async #housekeeping(now: number): Promise<void> {
    if (!this.#leader || this.#stopped) return;
    try {
      const tz = this.#engine.settings.timezone;
      await this.#engine.refreshPercentiles([...new Set([dayKey(now - 86_400_000, tz), dayKey(now, tz)])]);
      const pruned = await this.#engine.pruneRawResults(this.retentionDays, now);
      if (pruned) log.info('pruned raw check results', { rows: pruned });
    } catch (error) {
      log.error('housekeeping failed', { error });
    }
    for (const task of this.housekeepingTasks) {
      try {
        await task.run(now);
      } catch (error) {
        log.error('housekeeping task failed', { task: task.name, error });
      }
    }
  }
}
