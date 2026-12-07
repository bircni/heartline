import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { migrate, migrateTo } from '../src/db/migrations.ts';
import { testDb } from './helpers.ts';

describe('migrations', () => {
  it('leave the database as it was when one fails halfway', async () => {
    const db = testDb();
    await migrateTo(db.kysely, '0005_groups');
    // 0006 adds columns to incidents first and creates templates last.
    await db.kysely.schema.createTable('templates').addColumn('id', 'text').execute();
    await expect(migrate(db.kysely)).rejects.toThrow(/0006_incident_components failed/);
    await db.kysely.schema.dropTable('templates').execute();
    await migrate(db.kysely);
    const columns = (await db.kysely.introspection.getTables()).find((t) => t.name === 'incidents')?.columns;
    expect(columns?.filter((c) => c.name === 'impact_override')).toHaveLength(1);
    await db.close();
  });

  it('name the database error when one fails', async () => {
    const db = testDb();
    await db.kysely.schema.createTable('monitors').addColumn('id', 'text').execute();
    await expect(migrate(db.kysely)).rejects.toThrow(
      /migration 0001_initial failed: (table|relation) "?monitors"? already exists/,
    );
    await db.close();
  });

  it('say so when a newer heartline has upgraded the database', async () => {
    const db = testDb();
    await migrate(db.kysely);
    await (db.kysely as Kysely<any>)
      .insertInto('hl_migrations')
      .values({ name: '9999_future', timestamp: new Date().toISOString() })
      .execute();
    await expect(migrate(db.kysely)).rejects.toThrow(/newer version of heartline \(9999_future\)/);
    await db.close();
  });
});
