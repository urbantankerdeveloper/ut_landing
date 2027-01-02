import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { databasePool } from '../database.js'
import { applyDatabaseMigrations } from '../lib/databaseMigrations.js'
import { logger } from '../lib/logger.js'

async function main() {
  const migrationsDirectory = resolve(process.cwd(), 'supabase', 'migrations')
  const entries = await readdir(migrationsDirectory, { withFileTypes: true })
  const sqlFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
  if (sqlFiles.length === 0) {
    throw new Error(
      'No incremental SQL migrations are retained. supabase/001_initial.sql is destructive and cannot upgrade an existing database; use db:reset only for a disposable database.',
    )
  }
  if (!databasePool) throw new Error('SUPABASE_DB_URL is required to apply database migrations.')
  const migrations = await Promise.all(sqlFiles.map(async (file) => ({
    name: file.name,
    sql: await readFile(resolve(migrationsDirectory, file.name), 'utf8'),
  })))

  try {
    const client = await databasePool.connect()
    try {
      const applied = await applyDatabaseMigrations(client, migrations)
      logger.success('database.migrations_completed', { count: applied.length, migrations: applied })
    } finally {
      client.release()
    }
  } finally {
    await databasePool.end()
  }
}

await main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  logger.error('database.migrations_failed', { error: message })
  process.exitCode = 1
})
