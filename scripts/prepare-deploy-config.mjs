import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv } from 'vite'

// Fills the deploy-time placeholders in dist/.htaccess (Apache, Hostinger) and fails the build when a placeholder is left behind,
// so a policy with a missing origin never ships.
const root = fileURLToPath(new URL('../', import.meta.url))
const htaccessPath = join(root, 'dist', '.htaccess')
const env = loadEnv('production', root, '')

function originOf(url) {
  return url ? new URL(url).origin : ''
}

function supabaseProjectRef(value) {
  const configuredValue = value?.trim()
  if (!configuredValue) {
    throw new Error('prepare-deploy-config: SUPABASE_REF is not set. Set it to a project reference or https://<ref>.supabase.co.')
  }

  if (!configuredValue.includes('://')) {
    if (!/^[a-z0-9-]+$/i.test(configuredValue)) {
      throw new Error('prepare-deploy-config: SUPABASE_REF must be a project reference or https://<ref>.supabase.co.')
    }
    return configuredValue
  }

  let supabaseUrl
  try {
    supabaseUrl = new URL(configuredValue)
  } catch {
    throw new Error('prepare-deploy-config: SUPABASE_REF must be a project reference or https://<ref>.supabase.co.')
  }

  const match = supabaseUrl.hostname.match(/^([a-z0-9-]+)\.supabase\.co$/i)
  if (
    supabaseUrl.protocol !== 'https:'
    || supabaseUrl.port
    || supabaseUrl.username
    || supabaseUrl.password
    || supabaseUrl.pathname !== '/'
    || supabaseUrl.search
    || supabaseUrl.hash
    || !match
  ) {
    throw new Error('prepare-deploy-config: SUPABASE_REF URL must be https://<ref>.supabase.co.')
  }

  return match[1]
}

const supabaseRef = supabaseProjectRef(env.SUPABASE_REF)

const apiOrigin = originOf(env.VITE_API_BASE_URL)
if (!apiOrigin) throw new Error('prepare-deploy-config: VITE_API_BASE_URL is not set.')
const realtimeWsOrigin = apiOrigin.replace(/^http/, 'ws')
const supabaseOrigin = `https://${supabaseRef}.supabase.co`
const canonicalOrigin = originOf(env.VITE_SITE_ORIGIN) || 'https://www.urbantanker.in'
const indexPath = join(root, 'dist', 'index.html')
const replacements = {
  '<SUPABASE_REF>': supabaseRef,
  '__API_ORIGIN__': apiOrigin,
  '__REALTIME_WS_ORIGIN__': realtimeWsOrigin,
  '__SUPABASE_ORIGIN__': supabaseOrigin,
  '__CANONICAL_ORIGIN__': canonicalOrigin,
}

let text = await readFile(htaccessPath, 'utf8').catch(() => {
  throw new Error('prepare-deploy-config: dist/.htaccess not found. Run vite build first.')
})
for (const [placeholder, value] of Object.entries(replacements)) text = text.replaceAll(placeholder, value)
text = text.replace(' https://maps.googleapis.com http://localhost:8080 ws://localhost:8080;', ' https://maps.googleapis.com;')

const leftovers = Object.keys(replacements).filter((placeholder) => text.includes(placeholder))
if (leftovers.length > 0) {
  console.error(`prepare-deploy-config: placeholders are still present in dist/.htaccess: ${leftovers.join(', ')}`)
  process.exit(1)
}

await writeFile(htaccessPath, text)
for (const relativePath of ['index.html', 'robots.txt', 'sitemap.xml']) {
  const path = join(root, 'dist', relativePath)
  let deployText = await readFile(path, 'utf8').catch(() => null)
  if (deployText === null) continue
  for (const [placeholder, value] of Object.entries(replacements)) deployText = deployText.replaceAll(placeholder, value)
  deployText = deployText.replaceAll('https://urbantanker.com', canonicalOrigin)
  deployText = deployText.replaceAll('https://www.urbantanker.in', canonicalOrigin)
  await writeFile(path, deployText)
}
console.log(`prepare-deploy-config: filled dist config (api ${apiOrigin}, realtime ${realtimeWsOrigin}, canonical ${canonicalOrigin}).`)
