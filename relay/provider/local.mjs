// Run from relay/ after bun run build. No remote deploy config enables this entry point.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

process.umask(0o077)
const state = join(homedir(), '.relay-local')
mkdirSync(state, { recursive: true, mode: 0o700 })
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'))
config.main = '../runtime/dist/local.mjs'
config.assets.directory = '../client/dist'
config.secrets = { required: ['ACCESS_TEAM', 'ACCESS_AUD', 'OWNER_EMAIL', 'WORKSPACE_ORIGIN'] }
const dir = mkdtempSync('.local-host-')
try {
  const file = join(dir, 'wrangler.json')
  writeFileSync(file, JSON.stringify(config))
  const child = spawn('node_modules/.bin/workerd', ['serve', '--experimental', file, '--data-dir', state, '-s', 'http=127.0.0.1:8787'], {
    stdio: 'inherit', env: Object.fromEntries(['PATH', ...config.secrets.required].map(k => [k, process.env[k]])),
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
  process.exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', code => resolve(code ?? 1))
  })
} finally {
  rmSync(dir, { recursive: true, force: true })
}
