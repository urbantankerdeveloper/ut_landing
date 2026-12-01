import { describe, expect, it, vi } from 'vitest'
import { applyDatabaseMigrations, type MigrationClient } from './databaseMigrations.js'

function createMigrationClient() {
  const applied = new Map<string, string>()
  const executedSql: string[] = []
  const query = vi.fn(async (sql: string, values: string[] = []) => {
    if (sql.includes('select filename, checksum')) {
      return { rows: [...applied].map(([filename, checksum]) => ({ filename, checksum })) }
    }
    if (sql.startsWith('insert into public.schema_migrations')) {
      const [filename, checksum] = values
      if (filename === undefined || checksum === undefined) {
        throw new Error('Migration insert is missing its filename or checksum')
      }
      applied.set(filename, checksum)
    } else if (sql === 'rollback') {
      return { rows: [] }
    } else if (sql === 'commit' || sql === 'begin' || sql.includes('advisory_')) {
      return { rows: [] }
    } else if (!sql.includes('create table if not exists')) {
      executedSql.push(sql)
    }
    return { rows: [] }
  })
  return { client: { query } as MigrationClient, applied, executedSql, query }
}

describe('applyDatabaseMigrations', () => {
  it('applies migrations in order and skips already-applied files', async () => {
    const { client, executedSql } = createMigrationClient()
    const migrations = [
      { name: '002_add_orders.sql', sql: 'create table orders (id integer);' },
      { name: '001_add_profiles.sql', sql: 'create table profiles (id integer);' },
    ]

    await expect(applyDatabaseMigrations(client, migrations)).resolves.toEqual([
      '001_add_profiles.sql',
      '002_add_orders.sql',
    ])
    await expect(applyDatabaseMigrations(client, migrations)).resolves.toEqual([])
    expect(executedSql).toEqual([
      'create table profiles (id integer);',
      'create table orders (id integer);',
    ])
  })

  it('refuses to modify an applied migration', async () => {
    const { client } = createMigrationClient()
    await applyDatabaseMigrations(client, [{ name: '001_add_profiles.sql', sql: 'select 1;' }])

    await expect(
      applyDatabaseMigrations(client, [{ name: '001_add_profiles.sql', sql: 'select 2;' }]),
    ).rejects.toThrow('Applied migration was changed: 001_add_profiles.sql')
  })

  it('rolls back a failed migration and releases the advisory lock', async () => {
    const { client, query } = createMigrationClient()
    query.mockImplementation(async (sql: string) => {
      if (sql === 'select pg_advisory_lock(hashtext($1)::bigint)' || sql === 'begin' || sql === 'rollback' || sql === 'select pg_advisory_unlock(hashtext($1)::bigint)' || sql.includes('create table if not exists')) {
        return { rows: [] }
      }
      if (sql.includes('select filename, checksum')) return { rows: [] }
      if (sql === 'invalid sql') throw new Error('syntax error')
      return { rows: [] }
    })

    await expect(
      applyDatabaseMigrations(client, [{ name: '001_broken.sql', sql: 'invalid sql' }]),
    ).rejects.toThrow('Migration failed: 001_broken.sql')
    expect(query).toHaveBeenCalledWith('rollback')
    expect(query).toHaveBeenCalledWith('select pg_advisory_unlock(hashtext($1)::bigint)', ['urban_tanker_schema_migrations'])
  })

  it('rejects invalid and duplicate migration sequence names', async () => {
    const { client } = createMigrationClient()
    await expect(
      applyDatabaseMigrations(client, [{ name: 'initial.sql', sql: 'select 1;' }]),
    ).rejects.toThrow('Invalid migration filename')
    await expect(
      applyDatabaseMigrations(client, [
        { name: '001_first.sql', sql: 'select 1;' },
        { name: '001_second.sql', sql: 'select 2;' },
      ]),
    ).rejects.toThrow('Duplicate migration sequence: 001')
  })
})
