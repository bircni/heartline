import { type MonitorSpec, storedMonitorSpecSchema } from '@heartline/shared';
import type { Kysely, Transaction } from 'kysely';
import type { Plugin } from '../checks/plugins.ts';
import type { AppConfig } from '../config/schema.ts';
import type { Db } from '../db/index.ts';
import type { Database } from '../db/schema.ts';
import { log } from '../util/log.ts';
import { SECRET_KEYS, maskUrlSecrets } from '../util/secrets.ts';
import { configGroupId } from '../util/slug.ts';

export interface LoadedMonitor {
  id: string;
  name: string;
  /** Name of the group, for display. */
  group: string;
  groupId: string;
  spec: MonitorSpec;
  source: 'config' | 'db';
  paused: boolean;
  position: number;
}

export class NotFoundError extends Error {}
export class ConflictError extends Error {}

/**
 * Checks references a monitor spec makes to the rest of the system (installed plugins, configured
 * notifiers). Shared by the HTTP API and MCP so both reject the same specs.
 */
export function validateMonitorSpec(
  spec: MonitorSpec,
  deps: {
    plugins: {
      get(name: string): Plugin | undefined;
      resolveArgs(p: Plugin, args: Record<string, string | number | boolean>): unknown;
    };
    notifier: { has(id: string): boolean };
    monitors?: { get(id: string): unknown };
  },
): void {
  if (spec.type === 'plugin') {
    const plugin = deps.plugins.get(spec.plugin);
    if (!plugin) throw new ValidationError(`plugin "${spec.plugin}" is not installed`);
    try {
      deps.plugins.resolveArgs(plugin, spec.args);
    } catch (error) {
      throw new ValidationError((error as Error).message);
    }
  }
  const unknown = spec.notify.filter((n) => !deps.notifier.has(n));
  if (unknown.length) throw new ValidationError(`unknown notifiers: ${unknown.join(', ')}`);
  const missing = deps.monitors ? spec.dependsOn.filter((id) => !deps.monitors?.get(id)) : [];
  if (missing.length) throw new ValidationError(`unknown services in dependsOn: ${missing.join(', ')}`);
}

export class ValidationError extends Error {}

/** Placeholder the admin API returns instead of stored secrets; sending it back keeps the secret. */
export const SECRET_MASK = '••••••••';

/**
 * How the API shows one spec value: values under names like `token` or `Authorization` (push token, m365
 * client secret, headers, plugin args) and request bodies that mention one are masked, and so are the
 * password and secret query parameters of URLs.
 */
function maskValue(value: unknown, key: string): unknown {
  if (typeof value === 'string' && value !== '') {
    if (SECRET_KEYS.test(key) || (key === 'body' && SECRET_KEYS.test(value))) return SECRET_MASK;
    return maskUrlSecrets(value, SECRET_MASK);
  }
  return (typeof value === 'number' || typeof value === 'boolean') && SECRET_KEYS.test(key)
    ? SECRET_MASK
    : value;
}

function mask(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => mask(v));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v, k)]));
  return maskValue(value, key);
}

/** The spec without secrets, for API responses (every role). */
export function redactSpec(spec: MonitorSpec): MonitorSpec {
  return mask(spec) as MonitorSpec;
}

/**
 * The spec for the audit log, which keeps it for the whole retention period: masked like `redactSpec`, and a
 * request body always, as its secrets may go by any name (`pw=…`).
 */
export function auditSpec(spec: MonitorSpec): MonitorSpec {
  const s = redactSpec(spec);
  return s.type === 'http' && s.body ? { ...s, body: SECRET_MASK } : s;
}

function restore(value: unknown, stored: unknown, path: string, key = ''): unknown {
  if (Array.isArray(value))
    return value.map((v, i) => restore(v, Array.isArray(stored) ? stored[i] : undefined, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    const old = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, restore(v, old[k], path ? `${path}.${k}` : k, k)]),
    );
  }
  if (typeof value !== 'string' || !value.includes(SECRET_MASK) || value === stored) return value;
  // Sent back as shown: keep the stored value. Anything else around a mask cannot be pieced together.
  if (stored !== undefined && maskValue(stored, key) === value) return stored;
  throw new ValidationError(
    value === SECRET_MASK ? `${path} is required` : `${path}: enter the masked secrets again`,
  );
}

/**
 * Puts stored secrets back where an update sent a value exactly as `redactSpec` showed it. Without a
 * `current` spec (a new monitor) any mask is refused, so a copied spec cannot store it as the secret.
 */
export function restoreSecrets(spec: MonitorSpec, current: MonitorSpec | undefined): MonitorSpec {
  return restore(spec, current, '') as MonitorSpec;
}

/** Deletes a monitor and everything that references it (there are no foreign keys). */
export async function purgeMonitorRows(
  trx: Kysely<Database> | Transaction<Database>,
  id: string,
): Promise<void> {
  await trx.deleteFrom('monitors').where('id', '=', id).execute();
  await trx.deleteFrom('monitor_state').where('monitor_id', '=', id).execute();
  await trx.deleteFrom('check_results').where('monitor_id', '=', id).execute();
  await trx.deleteFrom('daily_rollups').where('monitor_id', '=', id).execute();
  await trx.deleteFrom('incident_services').where('monitor_id', '=', id).execute();
  await trx.deleteFrom('incident_update_components').where('monitor_id', '=', id).execute();
  // A window without services covers every service, so one that only had this service goes with it.
  const windows = await trx
    .selectFrom('maintenance_services')
    .select('maintenance_id')
    .where('monitor_id', '=', id)
    .execute();
  await trx.deleteFrom('maintenance_services').where('monitor_id', '=', id).execute();
  if (windows.length) {
    const ids = windows.map((w) => w.maintenance_id);
    const kept = await trx
      .selectFrom('maintenance_services')
      .select('maintenance_id')
      .where('maintenance_id', 'in', ids)
      .execute();
    const orphaned = ids.filter((m) => !kept.some((k) => k.maintenance_id === m));
    if (orphaned.length) {
      await trx.deleteFrom('maintenance_updates').where('maintenance_id', 'in', orphaned).execute();
      await trx.deleteFrom('maintenance_occurrences').where('maintenance_id', 'in', orphaned).execute();
      await trx.deleteFrom('maintenances').where('id', 'in', orphaned).execute();
    }
  }
  await trx.deleteFrom('monitor_software').where('monitor_id', '=', id).execute();
  await trx.deleteFrom('monitor_software_history').where('monitor_id', '=', id).execute();
  await trx.deleteFrom('monitor_vulnerabilities').where('monitor_id', '=', id).execute();
  await trx.deleteFrom('monitor_push').where('monitor_id', '=', id).execute();
}

export class MonitorService {
  #db: Db;
  #monitors: LoadedMonitor[] = [];
  /** Names of monitors that left status.yaml, for incidents and maintenance that still list them. */
  #removed = new Map<string, string>();
  #listeners = new Set<() => void>();
  #reloadStarted = 0;
  #reloadApplied = 0;
  /** Ids of stored specs that do not parse, already reported. */
  #invalid = new Set<string>();
  /**
   * Runs when a monitor is no longer checked, before a UI-created one is deleted and after one left
   * status.yaml (resolving its automatic incident); set by the app.
   */
  beforeRemove: (monitor: { id: string; name: string }) => Promise<void> = async () => {};

  constructor(db: Db) {
    this.#db = db;
  }

  onChange(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  list(): LoadedMonitor[] {
    return this.#monitors;
  }

  get(id: string): LoadedMonitor | undefined {
    return this.#monitors.find((m) => m.id === id);
  }

  require(id: string): LoadedMonitor {
    const m = this.get(id);
    if (!m) throw new NotFoundError(`service "${id}" not found`);
    return m;
  }

  /** Like `require`, but reloads first: another replica may have created or changed it since the last refresh. */
  async requireFresh(id: string): Promise<LoadedMonitor> {
    await this.reload();
    return this.require(id);
  }

  /** Display name of a service, also of one that left status.yaml; the id if there is none. */
  name(id: string): string {
    return this.get(id)?.name ?? this.#removed.get(id) ?? id;
  }

  /**
   * Makes config-defined monitors match status.yaml; UI-created monitors are left alone. Monitors that
   * left the file are hidden but keep their history, so a typo or a rename that is undone costs nothing;
   * purgeRemoved deletes them later. Returns the monitors removed now.
   */
  async reconcile(config: AppConfig): Promise<{ id: string; name: string }[]> {
    const db = this.#db.kysely;
    const now = Date.now();
    const wanted = config.groups.flatMap((g) =>
      g.monitors.map((m, mi) => ({ spec: m, group: configGroupId(g), position: mi })),
    );
    const existing = await db.selectFrom('monitors').select(['id', 'source']).execute();
    const bySource = new Map(existing.map((r) => [r.id, r.source]));
    const keep = new Set(wanted.map((w) => w.spec.id));
    const dropped = existing.filter((r) => r.source === 'config' && !keep.has(r.id)).map((r) => r.id);

    this.#forget(dropped);
    let removed: { id: string; name: string }[];
    try {
      removed = await db.transaction().execute(async (trx) => {
        for (const w of wanted) {
          if (bySource.get(w.spec.id) === 'db') {
            log.warn('status.yaml monitor replaces a UI-created monitor with the same id', { id: w.spec.id });
          }
          if (bySource.get(w.spec.id) === 'removed') {
            log.info('status.yaml brings back a removed monitor with its history', { id: w.spec.id });
          }
          const row = {
            group_id: w.group,
            name: w.spec.name,
            type: w.spec.type,
            spec: JSON.stringify(w.spec),
            source: 'config' as const,
            position: w.position,
            updated_at: now,
          };
          await trx
            .insertInto('monitors')
            .values({ id: w.spec.id, ...row, paused: 0, created_at: now })
            .onConflict((oc) => oc.column('id').doUpdateSet(row))
            .execute();
        }
        if (!dropped.length) return [];
        // Only rows still from status.yaml: another replica applying the same file reports its own.
        return trx
          .updateTable('monitors')
          .set({ source: 'removed', updated_at: now })
          .where('id', 'in', dropped)
          .where('source', '=', 'config')
          .returning(['id', 'name'])
          .execute();
      });
    } finally {
      await this.reload();
    }
    // No check resolves their automatic incidents any more; the incidents keep naming them.
    for (const m of removed) await this.beforeRemove(m);
    if (removed.length)
      log.warn('monitors left status.yaml; their history is kept for retention.rawDays', {
        ids: removed.map((r) => r.id),
        days: config.retention.rawDays,
      });
    for (const m of this.#monitors) {
      const missing = m.spec.dependsOn.filter((id) => !this.get(id));
      if (missing.length) log.warn('dependsOn names unknown services, ignoring them', { id: m.id, missing });
    }
    return removed;
  }

  /** Deletes monitors that left status.yaml before `before`, with their history. Returns how many. */
  async purgeRemoved(before: number): Promise<number> {
    const rows = await this.#db.kysely
      .selectFrom('monitors')
      .select('id')
      .where('source', '=', 'removed')
      .where('updated_at', '<', before)
      .execute();
    if (!rows.length) return 0;
    return this.#db.kysely.transaction().execute(async (trx) => {
      let purged = 0;
      for (const r of rows) {
        // Only while it is still removed: a reload may have brought it back, or the UI taken over its id.
        const res = await trx
          .deleteFrom('monitors')
          .where('id', '=', r.id)
          .where('source', '=', 'removed')
          .where('updated_at', '<', before)
          .executeTakeFirst();
        if (!Number(res.numDeletedRows)) continue;
        await purgeMonitorRows(trx, r.id);
        purged++;
      }
      return purged;
    });
  }

  async reload(): Promise<void> {
    // A slow reload must not overwrite the result of one that started after it (e.g. right after a change).
    const seq = ++this.#reloadStarted;
    // Group order first, then each monitor's place in its group.
    const rows = await this.#db.kysely
      .selectFrom('monitors')
      .leftJoin('monitor_groups', 'monitor_groups.id', 'monitors.group_id')
      .selectAll('monitors')
      .select(['monitor_groups.name as group_name', 'monitor_groups.position as group_position'])
      .orderBy('group_position')
      .orderBy('monitors.group_id')
      .orderBy('monitors.position')
      .orderBy('monitors.name')
      .execute();
    if (seq < this.#reloadApplied) return;
    this.#reloadApplied = seq;
    const next: LoadedMonitor[] = [];
    const removed = new Map<string, string>();
    const invalid = new Set<string>();
    for (const r of rows) {
      if (r.source === 'removed') {
        removed.set(r.id, r.name);
        continue;
      }
      const parsed = storedMonitorSpecSchema.safeParse(JSON.parse(r.spec));
      if (!parsed.success) {
        // Reloads run every few seconds; say it once per broken spec.
        if (!this.#invalid.has(r.id)) log.error('stored monitor spec is invalid, skipping', { id: r.id });
        invalid.add(r.id);
        continue;
      }
      next.push({
        id: r.id,
        name: r.name,
        group: r.group_name ?? r.group_id,
        groupId: r.group_id,
        spec: parsed.data,
        source: r.source,
        paused: Boolean(r.paused),
        position: r.position,
      });
    }
    this.#monitors = next;
    this.#removed = removed;
    this.#invalid = invalid;
    for (const fn of this.#listeners) fn();
  }

  /** Adds a UI-managed monitor to the group `groupId` (resolve names with GroupService first). */
  async create(spec: MonitorSpec, groupId: string): Promise<LoadedMonitor> {
    if (this.get(spec.id)) throw new ConflictError(`a service with id "${spec.id}" already exists`);
    const now = Date.now();
    await this.#db.kysely.transaction().execute(async (trx) => {
      // A monitor that left status.yaml gives way. Its history stays with the id, its push URL does not.
      const taken = await trx
        .deleteFrom('monitors')
        .where('id', '=', spec.id)
        .where('source', '=', 'removed')
        .executeTakeFirst();
      if (Number(taken.numDeletedRows))
        await trx.deleteFrom('monitor_push').where('monitor_id', '=', spec.id).execute();
      await trx
        .insertInto('monitors')
        .values({
          id: spec.id,
          group_id: groupId,
          name: spec.name,
          type: spec.type,
          spec: JSON.stringify(spec),
          source: 'db',
          position: 100_000 + this.#monitors.length,
          paused: 0,
          created_at: now,
          updated_at: now,
        })
        .execute();
    });
    await this.reload();
    return this.require(spec.id);
  }

  async update(id: string, spec: MonitorSpec, groupId: string): Promise<LoadedMonitor> {
    const current = this.require(id);
    if (current.source === 'config') throw new ConflictError('this service is managed in status.yaml');
    if (spec.id !== id) throw new ConflictError('the id of a service cannot be changed');
    await this.#db.kysely
      .updateTable('monitors')
      .set({
        group_id: groupId,
        name: spec.name,
        type: spec.type,
        spec: JSON.stringify(spec),
        updated_at: Date.now(),
      })
      .where('id', '=', id)
      .execute();
    await this.reload();
    return this.require(id);
  }

  /** Deletes a UI-managed monitor and returns it as it was. */
  async remove(id: string): Promise<LoadedMonitor> {
    const current = await this.requireFresh(id);
    if (current.source === 'config') throw new ConflictError('this service is managed in status.yaml');
    try {
      this.#forget([id]);
      // Before the purge, which takes the service off its automatic incident.
      await this.beforeRemove(current);
      await this.#db.kysely.transaction().execute((trx) => purgeMonitorRows(trx, id));
    } finally {
      await this.reload();
    }
    return current;
  }

  /**
   * Takes monitors that are no longer checked out of the list, so a check that ends now is not recorded and
   * cannot open an automatic incident that nothing would resolve.
   */
  #forget(ids: string[]): void {
    const gone = new Set(ids);
    this.#monitors = this.#monitors.filter((m) => !gone.has(m.id));
  }

  async setPaused(id: string, paused: boolean): Promise<LoadedMonitor> {
    await this.requireFresh(id);
    await this.#db.kysely
      .updateTable('monitors')
      .set({ paused: paused ? 1 : 0, updated_at: Date.now() })
      .where('id', '=', id)
      .execute();
    await this.reload();
    return this.require(id);
  }
}
