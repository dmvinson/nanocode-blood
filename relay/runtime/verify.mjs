import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

// Require completion evidence as well as a clean exit. In particular a skipped
// test, an early return or a truncated report cannot certify this domain.
process.chdir(resolve(import.meta.dirname, '..'))
const options = { encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL', env: { ...process.env, BLOOD_NO_VERDICT_CACHE: '1' } }
const report = JSON.parse(execFileSync('blood', ['test', '--json', '--offline', '--engine', 'native', '--show-output',
  'domain/authority_spec.blood'], { ...options, cwd: 'plugins' }))
assert.equal(report.ok, true)
assert.deepEqual([report.choices.length, report.picked, report.executed, report.passed], [1, 1, 1, 1])
assert.deepEqual([report.failed, report.skipped, report.refused, report.omitted, report.cached], [0, 0, 0, 0, 0])
const { path, observation } = report.choices[0]
assert.equal(path, 'domain/authority_spec.blood')
assert.equal(observation.stop, 'Complete')
assert.equal(observation.budget_reached, false)
assert.equal(observation.ran, 1)
assert.match(observation.stderr.trim(), /^domain\/authority_spec\.blood:\d+: grant observations=1280 delivery edges=120$/)
console.log(observation.stderr.trim())

// Never verify a stale client bundle left over from a previous build.
mkdirSync('client/.blood', { recursive: true })
const stage = mkdtempSync(resolve('client/.blood/verify-'))
try {
  const wasm = resolve(stage, 'view.wasm')
  execFileSync('blood', ['build', 'relay.view', '--offline', '--target', 'wasm32-unknown-unknown',
    '--emit', 'cdylib', '--opt', 'z', '-o', wasm], { ...options, cwd: 'client' })
  const verdict = execFileSync(process.execPath, ['runtime/verify-host.mjs', wasm], options)
  assert.equal(verdict.trim(), 'receipt decisions=3888 transcript transitions=1824')
  console.log('Finite conformance passed:', verdict.trim())
} finally {
  rmSync(stage, { recursive: true, force: true })
}
