import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.ts';
import { migrate } from '../src/db/migrations.ts';

describe('migrations', () => {
  it('name the database error when one fails', async () => {
    const db = openDb('sqlite::memory:');
    await db.kysely.schema.createTable('monitors').addColumn('id', 'text').execute();
    await expect(migrate(db.kysely)).rejects.toThrow(
      /migration 0001_initial failed: table "?monitors"? already exists/,
    );
    await db.close();
  });

  it('say so when a newer heartline has upgraded the database', async () => {
    const db = openDb('sqlite::memory:');
    await migrate(db.kysely);
    await (db.kysely as Kysely<any>)
      .insertInto('hl_migrations')
      .values({ name: '9999_future', timestamp: new Date().toISOString() })
      .execute();
    await expect(migrate(db.kysely)).rejects.toThrow(/newer version of heartline \(9999_future\)/);
    await db.close();
  });
});
