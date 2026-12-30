import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'

const sums = []
for (const entry of readdirSync('vendor', { recursive: true, withFileTypes: true })) {
  const path = `${entry.parentPath}/${entry.name}`
  if (entry.isDirectory()) continue
  assert(entry.isFile(), `Unexpected vendor entry: ${path}`)
  if (path === 'vendor/SHA256SUMS') continue
  const hash = new Bun.CryptoHasher('sha256').update(await Bun.file(path).arrayBuffer()).digest('hex')
  sums.push(`${hash}  ${path}`)
}
assert.deepEqual(sums.sort(), (await Bun.file('vendor/SHA256SUMS').text()).trimEnd().split('\n').sort(),
  'Vendor inventory or contents changed')
