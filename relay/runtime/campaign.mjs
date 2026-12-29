import { fork } from 'node:child_process'
import { parseArgs } from 'node:util'

function check(valid) {
  if (!valid) throw new Error('Invalid campaign input or world result')
}

function bytes(faults) {
  check(Array.isArray(faults))
  const copy = [...faults]
  for (const fault of copy) check(Number.isInteger(fault) && fault >= 0 && fault <= 255)
  return copy
}

function inputs() {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    start: { type: 'string' }, seeds: { type: 'string' }, replay: { type: 'string' },
  } })
  check(tokens.length === Object.keys(values).length)
  if (values.replay !== undefined) {
    check(tokens.length === 1)
    const trace = JSON.parse(values.replay)
    // Reject duplicate keys and numeric tokens that rounded during parsing.
    check(JSON.stringify(trace) === values.replay.replace(/\s/g, ''))
    check(Object.keys(trace).length === 2 && Number.isInteger(trace.seed))
    check(trace.seed >= 0 && trace.seed <= 0xffffffff)
    return { start: trace.seed, seeds: 1, replay: bytes(trace.faults) }
  }
  for (const value of Object.values(values)) check(/^(0|[1-9]\d*)$/.test(value))
  const start = Number(values.start ?? 0), seeds = Number(values.seeds ?? 1000)
  check(seeds > 0 && start + seeds <= 2 ** 32)
  return { start, seeds }
}

async function observe(run, seed, faults) {
  let trace
  try {
    trace = await run(seed, [...faults])
  } catch (error) {
    check(typeof error?.code === 'string' && error.code && typeof error.message === 'string' && error.message)
    return { failure: 'world:' + JSON.stringify([error.code, error.message]) }
  }
  // Snapshot before the next run can mutate shared objects. Reject lossy JSON.
  return { trace: JSON.stringify(trace, function (key, value) {
    check(value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)
      || (typeof value === 'object' && (Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value)))))
    check(this[key] === value && !Object.is(value, -0))
    return value
  }) }
}

// Keep the first differing field private, but don't shrink a mismatch in
// one observation into an unrelated mismatch in another.
function difference(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return []
  const left = Object.keys(a), right = Object.keys(b)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const key = left[i]
    if (key !== right[i]) return [[key, right[i]]]
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return [key, ...difference(a[key], b[key])]
  }
  return []
}

async function compare(run, seed, faults) {
  const a = await observe(run, seed, faults)
  const b = await observe(run, seed, faults)
  if (a.failure !== b.failure) return 'outcome:' + JSON.stringify([a.failure, b.failure])
  if (a.trace !== b.trace) return 'trace:' + JSON.stringify(difference(JSON.parse(a.trace), JSON.parse(b.trace)))
  return a.failure
}

// Restart after each deletion: removing a later fault can make an earlier
// one redundant. At the fixed point no single fault can be removed.
async function shrink(run, seed, faults, signature) {
  if (await compare(run, seed, []) === signature) return []
  // Greedy chunk deletion can discard a lone trigger in favor of a longer one.
  for (const fault of new Set(faults)) {
    if (await compare(run, seed, [fault]) === signature) return [fault]
  }
  for (let size = Math.floor(faults.length / 2); size > 0; size = Math.floor(size / 2)) {
    for (let i = 0; i < faults.length;) {
      const candidate = faults.toSpliced(i, size)
      if (await compare(run, seed, candidate) === signature) {
        faults = candidate
        i = 0
      } else i += size
    }
  }
  return faults
}

async function campaign({ start, seeds, replay }) {
  const { schedule, run } = await import('./world.mjs')
  for (let seed = start; seed < start + seeds; seed++) {
    const faults = replay ?? bytes(schedule(seed))
    if (!replay && JSON.stringify(faults) !== JSON.stringify(bytes(schedule(seed)))) {
      return { error: `Schedule diverged: --start ${seed} --seeds 1` }
    }
    const signature = await compare(run, seed, faults)
    if (!signature) continue
    const minimal = replay ?? await shrink(run, seed, faults, signature)
    const stable = replay !== undefined || await compare(run, seed, minimal) === signature
    const input = JSON.stringify({ seed, faults: stable ? minimal : faults })
    const reason = !stable ? 'Unstable failure' : signature.startsWith('world:') ? 'World failed' : 'Replay diverged'
    return { error: `${reason}: --replay '${input}'` }
  }
  return { ok: `Relay: ${seeds} ${seeds === 1 ? 'seed' : 'seeds'} starting at ${start}, identical traces on replay` }
}

// Keep world logs, exception details and traces out of CI, including on import
// failure. One child owns the entire range and only sends a final verdict.
if (process.send) {
  const verdict = await campaign(inputs())
  if (verdict.error) process.exitCode = 1
  process.send(verdict)
} else {
  const child = fork(import.meta.filename, process.argv.slice(2), { stdio: 'ignore' })
  let result
  child.on('message', verdict => { result = verdict })
  child.on('error', () => { process.exitCode = 1 })
  child.on('close', code => {
    if (code === 0 && result?.ok) console.log(result.ok)
    else {
      console.error(result?.error ?? 'Campaign failed before completion')
      process.exitCode = 1
    }
  })
}
