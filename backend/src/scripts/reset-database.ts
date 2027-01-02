import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { databasePool } from '../database.js'
import { applyDatabaseMigrations } from '../lib/databaseMigrations.js'
import { databaseResetRefusal } from '../lib/databaseGuards.js'
import { logger } from '../lib/logger.js'
import { supabase } from '../supabase.js'

if (!databasePool) throw new Error('SUPABASE_DB_URL is required to reset the database.')
const refusal = databaseResetRefusal(process.env)
if (refusal) throw new Error(`Database reset refused. ${refusal}`)

const migrationPath = join(process.cwd(), 'supabase', '001_initial.sql')
const sql = await readFile(migrationPath, 'utf8')
const storagePageSize = 1000
const storageDeleteBatchSize = 100

async function listStorageObjects(bucketName: string) {
  const paths: string[] = []
  const directories = ['']

  while (directories.length > 0) {
    const directory = directories.pop()!
    let offset = 0

    while (true) {
      const { data, error } = await supabase.storage
        .from(bucketName)
        .list(directory, { limit: storagePageSize, offset })
      if (error) throw new Error(`Failed to list storage bucket "${bucketName}" at "${directory}": ${error.message}`)

      const entries = data ?? []
      for (const entry of entries) {
        const path = directory ? `${directory}/${entry.name}` : entry.name
        if (entry.id === null) directories.push(path)
        else paths.push(path)
      }

      if (entries.length < storagePageSize) break
      offset += entries.length
    }
  }

  return paths
}

async function snapshotStorageObjects() {
  const { data: buckets, error } = await supabase.storage.listBuckets()
  if (error) throw new Error(`Failed to list storage buckets: ${error.message}`)

  const storageObjects = []
  for (const bucket of buckets) {
    storageObjects.push({ bucketName: bucket.name, paths: await listStorageObjects(bucket.name) })
  }
  return storageObjects
}

async function removeStorageObjects(storageObjects: Awaited<ReturnType<typeof snapshotStorageObjects>>) {
  for (const { bucketName, paths } of storageObjects) {
    for (let index = 0; index < paths.length; index += storageDeleteBatchSize) {
      const batch = paths.slice(index, index + storageDeleteBatchSize)
      const { error } = await supabase.storage.from(bucketName).remove(batch)
      if (error) throw new Error(`Failed to clear storage bucket "${bucketName}": ${error.message}`)
    }
  }
}

try {
  const storageObjects = await snapshotStorageObjects()
  const client = await databasePool.connect()
  try {
    // The canonical install is long-running DDL, so it runs without the pool's statement timeout.
    await client.query('set statement_timeout = 0')
    await client.query(sql)
    const migrationsDirectory = resolve(process.cwd(), 'supabase', 'migrations')
    const entries = await readdir(migrationsDirectory, { withFileTypes: true })
    const migrations = await Promise.all(entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
      .map(async (entry) => ({
        name: entry.name,
        sql: await readFile(resolve(migrationsDirectory, entry.name), 'utf8'),
      })))
    await applyDatabaseMigrations(client, migrations)
  } finally {
    client.release()
  }
  await removeStorageObjects(storageObjects)
  logger.success('database.reset_completed', { install: 'canonical' })
} finally {
  await databasePool.end()
}
