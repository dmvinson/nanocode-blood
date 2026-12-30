import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

// Require completion evidence as well as a clean exit. In particular a skipped
// test, an early return or a truncated report cannot certify this domain.
process.chdir(resolve(import.meta.dirname, '..'))
const options = { encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL', env: { ...process.env, BLOOD_NO_VERDICT_CACHE: '1' } }
const listed = JSON.parse(execFileSync('blood', ['test', '--list', '--offline', '--json'], options))
assert.equal(listed.ok, true)
assert.deepEqual([listed.listed, listed.picked, listed.omitted, listed.refused], [listed.choices.length, listed.choices.length, 0, 0])
const executed = []

function verify(file, expected, seeds = 1) {
  const report = JSON.parse(execFileSync('blood', ['test', '--json', '--offline', '--engine', 'native', '--show-output',
    ...(seeds > 1 ? ['--seeds', String(seeds)] : []), file], options))
  assert.equal(report.ok, true)
  const n = seeds === 1 ? expected.length : 1
  assert.deepEqual([report.choices.length, report.picked, report.executed, report.passed], [n, n, n, n])
  assert.deepEqual([report.failed, report.skipped, report.refused, report.omitted, report.cached], [0, 0, 0, 0, 0])
  const results = report.choices.flatMap(({ path, name, observation }) => {
    assert.equal(path, file)
    executed.push(`${path}:${name}`)
    assert.equal(observation.stop, 'Complete')
    assert.equal(observation.budget_reached, false)
    assert.equal(observation.engine, 'native')
    assert.equal(observation.ran, seeds)
    const lines = observation.stderr.trim().split('\n')
    assert.equal(lines.length, seeds)
    return lines.map((entry, seed) => {
      const line = /^([^:]+):\d+: (.+)$/.exec(entry)
      assert.equal(line?.[1], file, `Missing completion evidence: ${entry}`)
      if (seeds === 1) return line[2]
      const prefix = `seed=${seed} `
      assert.ok(line[2].startsWith(prefix), entry)
      return line[2].slice(prefix.length)
    })
  })
  if (seeds === 1) {
    assert.deepEqual(results.sort(), expected)
    console.log(`Finite conformance ${file}: ${results.join('; ')}`)
  } else {
    assert.deepEqual(new Set(results), new Set(expected))
    console.log(`Sampled ${file}: ${seeds} seeds, ${expected.length} coverage classes`)
  }
}

verify('runtime/kernel/task_spec.blood', [
  'command effects=504',
  'transitions=154 publications=112 resumes=16 approvals=49 vertices=7',
])
verify('runtime/kernel/policy_spec.blood', [
  'grant changes=120 admissions=720',
  'model routes=455 continuations=224 calls=54',
])
verify('domain/authority_spec.blood', ['grant observations=1280 delivery edges=120'])
verify('domain/scenario_tests.blood', ['commands=64 returned=false', 'commands=64 returned=true'], 64)
const paths = []
for (const device of ['phone', 'web']) for (const early of [false, true]) for (const provider of ['chatgpt', 'zen', 'anthropic']) {
  paths.push(`${device} ${early} ${provider}`)
}
verify('runtime/kernel/native_tests.blood', paths, 64)
assert.deepEqual(executed.sort(), listed.choices.map(({ path, name }) => `${path}:${name}`).sort(), 'Unverified Blood tests')

// Never verify a stale client bundle left over from a previous build.
mkdirSync('client/.blood', { recursive: true })
const stage = mkdtempSync(resolve('client/.blood/verify-'))
try {
  const wasm = resolve(stage, 'view.wasm')
  execFileSync('blood', ['build', 'relay.view', '--offline', '--target', 'wasm32-unknown-unknown',
    '--emit', 'cdylib', '--opt', 'z', '-o', wasm], { ...options, cwd: 'client' })
  const verdict = execFileSync(process.execPath, ['runtime/verify-host.mjs', wasm], options)
  assert.equal(verdict.trim(), 'receipt decisions=5184 untargeted=5184 transcript transitions=2432 uploads=128 published=18')
  console.log('Finite conformance passed:', verdict.trim())
} finally {
  rmSync(stage, { recursive: true, force: true })
}
