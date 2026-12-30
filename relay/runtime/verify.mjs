import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

// Require completion evidence as well as a clean exit. In particular a skipped
// test, an early return or a truncated report cannot certify this domain.
process.chdir(resolve(import.meta.dirname, '..'))
const options = { encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL', env: { ...process.env, BLOOD_NO_VERDICT_CACHE: '1' } }

function verify(file, expected, seeds = 1) {
  const report = JSON.parse(execFileSync('blood', ['test', '--json', '--offline', '--engine', 'native', '--show-output',
    ...(seeds > 1 ? ['--seeds', String(seeds)] : []), file], options))
  assert.equal(report.ok, true)
  const n = expected.length
  assert.deepEqual([report.choices.length, report.picked, report.executed, report.passed], [n, n, n, n])
  assert.deepEqual([report.failed, report.skipped, report.refused, report.omitted, report.cached], [0, 0, 0, 0, 0])
  const results = report.choices.map(({ path, observation }) => {
    assert.equal(path, file)
    assert.equal(observation.stop, 'Complete')
    assert.equal(observation.budget_reached, false)
    assert.equal(observation.engine, 'native')
    assert.equal(observation.ran, seeds)
    const lines = observation.stderr.trim().split('\n')
    assert.equal(lines.length, seeds)
    const evidence = lines.map(entry => {
      const line = /^([^:]+):\d+: (.+)$/.exec(entry)
      assert.equal(line?.[1], file, `Missing completion evidence: ${entry}`)
      return line[2]
    })
    assert.equal(new Set(evidence).size, 1)
    return evidence[0]
  })
  assert.deepEqual(results.sort(), expected)
  for (const result of results) console.log(`${file}: ${result}`)
}

verify('runtime/kernel/task_spec.blood', [
  'command effects=504',
  'transitions=154 publications=112 resumes=16 approvals=49 vertices=7',
])
verify('domain/authority_spec.blood', ['grant observations=1280 delivery edges=120'])
verify('runtime/kernel/native_tests.blood', ['native conversation complete'], 64)

// Never verify a stale client bundle left over from a previous build.
mkdirSync('client/.blood', { recursive: true })
const stage = mkdtempSync(resolve('client/.blood/verify-'))
try {
  const wasm = resolve(stage, 'view.wasm')
  execFileSync('blood', ['build', 'relay.view', '--offline', '--target', 'wasm32-unknown-unknown',
    '--emit', 'cdylib', '--opt', 'z', '-o', wasm], { ...options, cwd: 'client' })
  const verdict = execFileSync(process.execPath, ['runtime/verify-host.mjs', wasm], options)
  assert.equal(verdict.trim(), 'receipt decisions=5184 transcript transitions=2432')
  console.log('Finite conformance passed:', verdict.trim())
} finally {
  rmSync(stage, { recursive: true, force: true })
}
