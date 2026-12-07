import { readFile, stat } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const distDir = fileURLToPath(new URL('../dist/', import.meta.url))
const html = await readFile(resolve(distDir, 'index.html'), 'utf8')
const assetPaths = [...new Set([
  ...[...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map((match) => match[1]),
])]

const jsPaths = assetPaths.filter((path) => path.endsWith('.js'))
const cssPaths = assetPaths.filter((path) => path.endsWith('.css'))
const sizes = async (paths) => {
  let raw = 0
  let gzip = 0
  for (const path of paths) {
    const source = await readFile(resolve(distDir, `.${path}`))
    raw += (await stat(resolve(distDir, `.${path}`))).size
    gzip += gzipSync(source).length
  }
  return { raw, gzip }
}

const js = await sizes(jsPaths)
const css = await sizes(cssPaths)
const failures = []
if (js.raw > 700_000) failures.push(`initial JS raw ${js.raw} bytes exceeds 700000-byte budget`)
if (js.gzip > 230_000) failures.push(`initial JS gzip ${js.gzip} bytes exceeds 230000-byte budget`)
if (css.raw > 220_000) failures.push(`initial CSS raw ${css.raw} bytes exceeds 220000-byte budget`)
if (css.gzip > 70_000) failures.push(`initial CSS gzip ${css.gzip} bytes exceeds 70000-byte budget`)

if (failures.length) {
  console.error('bundle budget failed:')
  failures.forEach((failure) => console.error(`  ${failure}`))
  process.exit(1)
}
console.log(`bundle budget passed: JS ${js.raw} raw / ${js.gzip} gzip, CSS ${css.raw} raw / ${css.gzip} gzip`)
