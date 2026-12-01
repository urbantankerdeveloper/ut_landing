import { createHash } from 'node:crypto'

export type DatabaseMigration = {
  name: string
  sql: string
}

type MigrationQueryResult = {
  rows: Array<{ filename?: string; checksum?: string }>
}

export type MigrationClient = {
  query: (sql: string, values?: string[]) => Promise<MigrationQueryResult>
}

const migrationFilenamePattern = /^\d{3,}_[a-z0-9][a-z0-9_-]*\.sql$/i
const migrationLockName = 'urban_tanker_schema_migrations'

export async function applyDatabaseMigrations(
  client: MigrationClient,
  migrations: readonly DatabaseMigration[],
): Promise<string[]> {
  const orderedMigrations = [...migrations].sort((a, b) => a.name.localeCompare(b.name))
  const seenPrefixes = new Set<string>()
  for (const migration of orderedMigrations) {
    if (!migrationFilenamePattern.test(migration.name)) {
      throw new Error(`Invalid migration filename: ${migration.name}`)
    }
    const prefix = migration.name.slice(0, migration.name.indexOf('_')).toLowerCase()
    if (seenPrefixes.has(prefix)) {
      throw new Error(`Duplicate migration sequence: ${prefix}`)
    }
    seenPrefixes.add(prefix)
  }

  await client.query('select pg_advisory_lock(hashtext($1)::bigint)', [migrationLockName])
  try {
    await client.query(`
      create table if not exists public.schema_migrations (
        filename text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `)
    const result = await client.query('select filename, checksum from public.schema_migrations')
    const applied = new Map<string, string>()
    for (const row of result.rows) {
      if (typeof row.filename !== 'string' || typeof row.checksum !== 'string') {
        throw new Error('Database migration history contains an invalid row.')
      }
      applied.set(row.filename, row.checksum)
    }
    const diskNames = new Set(orderedMigrations.map(({ name }) => name))

    for (const appliedName of applied.keys()) {
      if (!diskNames.has(appliedName)) {
        throw new Error(`Applied migration is missing from this release: ${appliedName}`)
      }
    }

    const newlyApplied: string[] = []
    for (const migration of orderedMigrations) {
      const checksum = createHash('sha256').update(migration.sql).digest('hex')
      const existingChecksum = applied.get(migration.name)
      if (existingChecksum !== undefined) {
        if (existingChecksum !== checksum) {
          throw new Error(`Applied migration was changed: ${migration.name}`)
        }
        continue
      }

      await client.query('begin')
      try {
        await client.query(migration.sql)
        await client.query(
          'insert into public.schema_migrations (filename, checksum) values ($1, $2)',
          [migration.name, checksum],
        )
        await client.query('commit')
        newlyApplied.push(migration.name)
      } catch (error) {
        try {
          await client.query('rollback')
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `Migration ${migration.name} failed and its transaction could not be rolled back.`,
            { cause: rollbackError },
          )
        }
        throw new Error(`Migration failed: ${migration.name}`, { cause: error })
      }
    }
    return newlyApplied
  } finally {
    await client.query('select pg_advisory_unlock(hashtext($1)::bigint)', [migrationLockName])
  }
}
