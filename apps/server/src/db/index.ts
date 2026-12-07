import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NodeSqliteDialect } from '@better-auth/kysely-adapter/node-sqlite-dialect';
import { type DialectAdapter, Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { log } from '../util/log.ts';
import type { Database } from './schema.ts';

export type DbKind = 'sqlite' | 'postgres';

export interface Db {
  kind: DbKind;
  kysely: Kysely<Database>;
  /** Present for Postgres; used for advisory-lock leader election. */
  pool: pg.Pool | null;
  close(): Promise<void>;
}

// int8 (bigint) columns hold millisecond timestamps, which fit safely in a JS number.
pg.types.setTypeParser(20, (v) => Number(v));
// numeric (e.g. avg()) is returned as text by default.
pg.types.setTypeParser(1700, (v) => Number(v));

/**
 * SQLite rolls back DDL like any other statement, but the dialect does not say so. Saying it makes the
 * migrator run an upgrade in a transaction, so a migration that fails halfway leaves nothing behind.
 */
class SqliteDialect extends NodeSqliteDialect {
  override createAdapter(): DialectAdapter {
    return Object.defineProperty(super.createAdapter(), 'supportsTransactionalDdl', { value: true });
  }
}

export function openDb(url: string): Db {
  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) {
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    // pg reports a connection that a database restart or failover ends as an 'error' event, and an
    // 'error' event nobody listens to ends the process. Idle connections report it on the pool; on a
    // connection in use, the query fails anyway.
    pool.on('error', (error) => log.warn('lost a database connection', { error }));
    pool.on('connect', (client) => client.on('error', () => {}));
    const kysely = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
    return { kind: 'postgres', kysely, pool, close: () => kysely.destroy() };
  }
  const path = url.replace(/^sqlite:(\/\/)?/, '');
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
  const database = new DatabaseSync(path);
  database.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  const kysely = new Kysely<Database>({ dialect: new SqliteDialect({ database }) });
  return { kind: 'sqlite', kysely, pool: null, close: () => kysely.destroy() };
}
