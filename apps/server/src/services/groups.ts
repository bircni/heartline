import type { GroupDto } from '@heartline/shared';
import type { AppConfig } from '../config/schema.ts';
import type { Db } from '../db/index.ts';
import type { MonitorGroupTable } from '../db/schema.ts';
import { configGroupId, slugify } from '../util/slug.ts';
import { ConflictError, NotFoundError } from './monitors.ts';

/** Groups created in the UI or API sort after the ones from status.yaml. */
const DB_POSITION = 100_000;

export interface GroupInput {
  name: string;
  description?: string | null;
  collapsed?: boolean;
  hideUnlessDegraded?: boolean;
}

const toDto = (r: MonitorGroupTable): GroupDto => ({
  id: r.id,
  name: r.name,
  description: r.description,
  collapsed: Boolean(r.collapsed),
  hideUnlessDegraded: Boolean(r.hide_unless_degraded),
  source: r.source,
  position: r.position,
});

/** Groups of services: from status.yaml (read-only in the UI) or created in the UI and API. */
export class GroupService {
  readonly #db: Db;
  #groups: GroupDto[] = [];
  #reloadStarted = 0;
  #reloadApplied = 0;

  constructor(db: Db) {
    this.#db = db;
  }

  /** All groups in display order. */
  list(): GroupDto[] {
    return this.#groups;
  }

  get(id: string): GroupDto | undefined {
    return this.#groups.find((g) => g.id === id);
  }

  require(id: string): GroupDto {
    const g = this.get(id);
    if (!g) throw new NotFoundError(`group "${id}" not found`);
    return g;
  }

  /** A group by id, exact name or (case-insensitive) name; names that differ in case can be different groups. */
  find(idOrName: string): GroupDto | undefined {
    const name = idOrName.trim();
    const lower = name.toLowerCase();
    return (
      this.get(idOrName) ??
      this.#groups.find((g) => g.name === name) ??
      this.#groups.find((g) => g.name.toLowerCase() === lower)
    );
  }

  async reload(): Promise<void> {
    // A slow reload must not overwrite the result of one that started after it (e.g. right after a change).
    const seq = ++this.#reloadStarted;
    const rows = await this.#db.kysely
      .selectFrom('monitor_groups')
      .selectAll()
      .orderBy('position')
      .orderBy('name')
      .execute();
    if (seq < this.#reloadApplied) return;
    this.#reloadApplied = seq;
    this.#groups = rows.map(toDto);
  }

  /** Makes groups from status.yaml match the file. Call `prune` once the monitors are reconciled too. */
  async reconcile(config: AppConfig, now = Date.now()): Promise<void> {
    await this.#db.kysely.transaction().execute(async (trx) => {
      // A group whose id changed (e.g. given its own `id` because two names give the same one) keeps the
      // UI-created monitors of the group that had its name; collected first, since two groups can swap ids.
      // A group with its own `id` keeps that identity when renamed, so its monitors stay with it.
      const moves: { ids: string[]; to: string }[] = [];
      const rows = await trx
        .selectFrom('monitor_groups')
        .select(['id', 'name'])
        .where('source', '=', 'config')
        .execute();
      for (const r of rows) {
        const holder = config.groups.find((g) => configGroupId(g) === r.id);
        if (holder && (holder.id || holder.name === r.name)) continue;
        const named = config.groups.find((g) => g.name === r.name);
        if (!named) continue;
        const ui = await trx
          .selectFrom('monitors')
          .select('id')
          .where('group_id', '=', r.id)
          .where('source', '=', 'db')
          .execute();
        if (ui.length) moves.push({ ids: ui.map((m) => m.id), to: configGroupId(named) });
      }
      for (const [i, g] of config.groups.entries()) {
        const row = {
          name: g.name,
          description: g.description ?? null,
          position: i,
          collapsed: g.collapsed ? 1 : 0,
          hide_unless_degraded: g.hideUnlessDegraded ? 1 : 0,
          source: 'config' as const,
          updated_at: now,
        };
        await trx
          .insertInto('monitor_groups')
          .values({ id: configGroupId(g), ...row, created_at: now })
          .onConflict((oc) => oc.column('id').doUpdateSet(row))
          .execute();
      }
      for (const m of moves)
        await trx.updateTable('monitors').set({ group_id: m.to }).where('id', 'in', m.ids).execute();
    });
    await this.reload();
  }

  /**
   * Groups that left status.yaml: deleted when empty, otherwise kept as UI-managed groups so the monitors
   * created in the UI that use them keep their place.
   */
  async prune(config: AppConfig, now = Date.now()): Promise<void> {
    const wanted = new Set(config.groups.map(configGroupId));
    const stale = this.#groups.filter((g) => g.source === 'config' && !wanted.has(g.id));
    for (const g of stale) {
      const used = await this.#db.kysely
        .selectFrom('monitors')
        .select('id')
        .where('group_id', '=', g.id)
        .where('source', '!=', 'removed')
        .limit(1)
        .executeTakeFirst();
      if (used)
        await this.#db.kysely
          .updateTable('monitor_groups')
          .set({ source: 'db', position: DB_POSITION + g.position, updated_at: now })
          .where('id', '=', g.id)
          .execute();
      else await this.#db.kysely.deleteFrom('monitor_groups').where('id', '=', g.id).execute();
    }
    if (stale.length) await this.reload();
  }

  async create(input: GroupInput & { id?: string }, now = Date.now()): Promise<GroupDto> {
    const base = input.id ?? slugify(input.name);
    let id = base;
    if (input.id && this.get(id)) throw new ConflictError(`a group with id "${id}" already exists`);
    for (let n = 2; this.get(id); n++) id = `${base}-${n}`;
    const last = Math.max(
      DB_POSITION,
      ...this.#groups.filter((g) => g.source === 'db').map((g) => g.position),
    );
    await this.#db.kysely
      .insertInto('monitor_groups')
      .values({
        id,
        name: input.name,
        description: input.description ?? null,
        position: last + 1,
        collapsed: input.collapsed ? 1 : 0,
        hide_unless_degraded: input.hideUnlessDegraded ? 1 : 0,
        source: 'db',
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.reload();
    return this.require(id);
  }

  async update(id: string, input: Partial<GroupInput>, now = Date.now()): Promise<GroupDto> {
    const g = this.require(id);
    if (g.source === 'config') throw new ConflictError('this group is managed in status.yaml');
    await this.#db.kysely
      .updateTable('monitor_groups')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.collapsed !== undefined ? { collapsed: input.collapsed ? 1 : 0 } : {}),
        ...(input.hideUnlessDegraded !== undefined
          ? { hide_unless_degraded: input.hideUnlessDegraded ? 1 : 0 }
          : {}),
        updated_at: now,
      })
      .where('id', '=', id)
      .execute();
    await this.reload();
    return this.require(id);
  }

  async remove(id: string): Promise<void> {
    const g = this.require(id);
    if (g.source === 'config') throw new ConflictError('this group is managed in status.yaml');
    const used = await this.#db.kysely
      .selectFrom('monitors')
      .select('id')
      .where('group_id', '=', id)
      .where('source', '!=', 'removed')
      .limit(1)
      .executeTakeFirst();
    if (used) throw new ConflictError('move or delete the services in this group first');
    await this.#db.kysely.deleteFrom('monitor_groups').where('id', '=', id).execute();
    await this.reload();
  }

  /** Puts the UI-managed groups in the given order; groups from status.yaml keep the file's order. */
  async reorder(ids: string[], now = Date.now()): Promise<GroupDto[]> {
    for (const id of ids) {
      const g = this.require(id);
      if (g.source === 'config') throw new ConflictError(`group "${id}" is managed in status.yaml`);
    }
    await this.#db.kysely.transaction().execute(async (trx) => {
      for (const [i, id] of ids.entries())
        await trx
          .updateTable('monitor_groups')
          .set({ position: DB_POSITION + 1 + i, updated_at: now })
          .where('id', '=', id)
          .execute();
    });
    await this.reload();
    return this.list();
  }
}
