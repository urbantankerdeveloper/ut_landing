import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const distDir = fileURLToPath(new URL('../dist/', import.meta.url))
const secretPatterns = [
  ['Google Maps API key', /\bAIza[0-9A-Za-z_-]{20,}\b/],
  ['Stripe/live secret', /\bsk_live_[0-9A-Za-z_-]+\b/],
  ['Supabase service role', /\bservice_role\b/i],
  ['JWT-like token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
]

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await walk(path))
    else files.push(path)
  }
  return files
}

const failures = []
for (const path of await walk(distDir)) {
  if (!/\.(?:html|js|css|json|txt|xml|map)$/.test(path)) continue
  const text = await readFile(path, 'utf8').catch(() => '')
  for (const [label, pattern] of secretPatterns) {
    if (pattern.test(text)) failures.push(`${path}: ${label}`)
  }
}

if (failures.length) {
  console.error('dist secret scan failed:')
  failures.forEach((failure) => console.error(`  ${failure}`))
  process.exit(1)
}
console.log('dist secret scan passed.')
