import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

// The runtime suite needs the live worker started by acceptance.mjs.
const suites = {
  core: ['plugins/plugins.test.mjs', 'mcp/manager/manager.test.mjs', 'mcp/stdio/stdio.test.mjs',
    'runtime/notifications.test.mjs', 'runtime/tasks.test.mjs'],
  cloudflare: [...new Bun.Glob('provider/*.test.mjs').scanSync(), 'mcp/transport/transport.test.mjs'],
  runtime: ['runtime/runtime.test.mjs'],
}

function* discover(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (!['.git', '.blood', '.wrangler', 'node_modules', 'dist'].includes(entry.name)) yield* discover(path)
    } else if (/(^|[.\-_])(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) yield path
  }
}
assert.deepEqual([...discover('..')].sort(), Object.values(suites).flat().map(file => `../relay/${file}`).sort(),
  'Assign every test file to a suite in relay/tests.mjs')

const suite = process.argv[2]
const files = suites[suite]
if (suite === 'cloudflare') execFileSync('node', ['--test', ...files], { stdio: 'inherit' })
else for (const file of files) execFileSync('bun', ['test', '--timeout', '60000', `./${file}`], { stdio: 'inherit' })
