import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { project } from './schedules.mjs'

const revision = process.env.GITHUB_SHA ?? `local:${Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: import.meta.dirname }).stdout.toString().trim()}`
const lanes = ['campaign', 'history', 'concurrent']
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function check(ok) {
  if (!ok) throw new Error('Invalid replay or incomplete observation')
}

// No free text in this format. Round-trip before field validation to reject
// duplicate keys and numeric tokens that rounded during parsing.
function parse(raw) {
  const value = JSON.parse(raw)
  check(JSON.stringify(value) === raw.replace(/\s/g, ''))
  return value
}

async function validate(record, expected) {
  const { version, revision, lane, seed, actions, property } = record
  check(version === 1 && Object.keys(record).length === 6 && lanes.includes(lane) && (!expected || expected === lane))
  check(typeof revision === 'string' && /^(local:)?[0-9a-f]{40}$/.test(revision))
  check(property === null || typeof property === 'string' && /^[0-9a-f]{64}$/.test(property))
  check(Number.isInteger(seed) && seed >= 0 && seed < 2 ** 32 && Array.isArray(actions) && actions.length <= 8192)
  if (lane === 'campaign') {
    const { schedule } = await import('./world.mjs')
    check(actions.length <= 16 && new Set(actions.map(f => f.site)).size === actions.length)
    check(isDeepStrictEqual(schedule(seed, actions).faults, actions))
  } else if (lane === 'history') {
    const plan = project('shrink_history', { inputs: actions, start: 0, count: 0 })
    check(plan && isDeepStrictEqual(plan.map(step => step.input), actions))
  } else {
    const { concurrentPlan } = await import('./concurrency.mjs')
    check(actions.every(a => typeof a === 'string') && isDeepStrictEqual(concurrentPlan(seed, actions), actions))
  }
  return record
}

async function input(raw, lane) {
  const data = parse(raw)
  // Build 8 encoded sites as bytes. Build 11 allowed omitted variants and
  // stored histories as bare arrays, whose execution never used the seed.
  if (lane === 'campaign' && Object.keys(data).length === 2 && Array.isArray(data.faults)) {
    const { seed, faults } = data
    check(Number.isInteger(seed) && seed >= 0 && seed < 2 ** 32)
    check(faults.every(f => Number.isInteger(f) && f >= 0 && f <= 255) ||
      faults.every(f => typeof f?.site === 'string' && Object.keys(f).every(k => k === 'site' || k === 'variant') &&
        (f.variant === undefined || Number.isInteger(f.variant) && f.variant >= 0 && f.variant < 16)))
    const { schedule } = await import('./world.mjs')
    return { lane, seed, actions: schedule(seed, faults).faults, property: null }
  }
  if (lane === 'history' && Array.isArray(data)) {
    return validate({ version: 1, revision, lane, seed: 0, actions: data, property: null })
  }
  return validate(data, lane)
}

async function generate(lane, seed, steps) {
  if (lane === 'campaign') {
    const { schedule } = await import('./world.mjs')
    const plan = schedule(seed)
    check(isDeepStrictEqual(plan, schedule(seed, plan.faults)))
    return plan.faults
  }
  if (lane === 'history') {
    const actions = project('history', { seed, steps })
    check(actions.length === steps)
    return actions
  }
  return (await import('./concurrency.mjs')).concurrentPlan(seed)
}

// The child never writes observations or exception details to the console or
// disk. The parent compares private snapshots and publishes only a fingerprint.
async function observe({ lane, seed, actions }) {
  let result
  try {
    if (lane === 'campaign') result = await (await import('./world.mjs')).run(seed, actions)
    else if (lane === 'history') {
      const plan = project('shrink_history', { inputs: actions, start: 0, count: 0 })
      result = await (await import('./histories.mjs')).runHistory(plan)
    } else result = await (await import('./concurrency.mjs')).runConcurrent(seed, actions)
  } catch (error) {
    check(typeof error?.code === 'string' && error.code && typeof error.message === 'string' && error.message)
    return { failure: fingerprint([lane, error.code, error.message]) }
  }
  return { trace: JSON.stringify(result, function (key, value) {
    check(value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)
      || (typeof value === 'object' && (Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value)))))
    check(this[key] === value && !Object.is(value, -0))
    return value
  }) }
}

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

// Amortize startup over a seed range. Each corpus entry and each final
// counterexample starts an independent pair with no prior world state.
function pair() {
  const children = [0, 1].map(() => fork(import.meta.filename, [], { stdio: 'ignore' }))
  return {
    async compare(record) {
      const [a, b] = await Promise.all(children.map(child => new Promise((resolve, reject) => {
        function fail() { reject(new Error('Replay child failed')) }
        child.once('exit', fail).once('error', fail).once('message', result => {
          child.off('exit', fail).off('error', fail)
          resolve(result)
        })
        child.send(record)
      })))
      if (a.failure !== b.failure) return fingerprint([record.lane, 'outcome', a.failure, b.failure])
      if (a.trace !== b.trace) return fingerprint([record.lane, 'trace', difference(JSON.parse(a.trace), JSON.parse(b.trace))])
      return a.failure ?? null
    },
    [Symbol.dispose]() { for (const child of children) if (child.connected) child.disconnect() },
  }
}

async function shrink(record, workers) {
  const { lane, seed, property } = record
  let { actions } = record
  const matches = candidate => workers.compare({ ...record, actions: candidate }).then(result => result === property)
  if (lane === 'campaign') {
    if (await matches([])) return []
    for (const fault of actions) if (await matches([fault])) return [fault]
  }
  // Restart after each successful deletion. The final pass tries every
  // individual deletion, without re-drawing choices or repairing invalid ones.
  for (let count = actions.length; count > 0; count = Math.floor(count / 2)) {
    for (let start = 0; start < actions.length;) {
      let candidate = actions.toSpliced(start, count)
      if (lane === 'history') {
        const plan = project('shrink_history', { inputs: actions, start, count })
        candidate = plan?.map(step => step.input)
      } else if (lane === 'concurrent') {
        const { concurrentPlan } = await import('./concurrency.mjs')
        if (!isDeepStrictEqual(candidate, concurrentPlan(seed, candidate))) candidate = null
      }
      if (candidate && await matches(candidate)) {
        actions = candidate
        start = 0
      } else start += count
    }
  }
  return actions
}

async function replay(record) {
  using workers = pair()
  const actual = await workers.compare(record)
  if (actual) {
    console.error(record.property && record.property !== actual ? 'Different property failed' : 'Replay failed', actual)
    process.exitCode = 1
  }
}

async function cli(legacy) {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    start: { type: 'string' }, seeds: { type: 'string' }, steps: { type: 'string' }, replay: { type: 'string' },
    lane: { type: 'string' }, corpus: { type: 'boolean' },
  } })
  check(tokens.length === Object.keys(values).length)
  if (values.corpus) {
    check(!legacy && tokens.length === 1)
    const records = parse(await Bun.file(new URL('./corpus.json', import.meta.url)).text())
    check(Array.isArray(records) && lanes.every(lane => records.some(record => record.lane === lane)))
    for (const record of records) await replay(await validate(record))
    if (!process.exitCode) console.log(`Relay: ${records.length} corpus entries replayed in fresh processes`)
    return
  }
  if (values.replay !== undefined) {
    check(tokens.length === 1)
    const raw = legacy === 'campaign' ? values.replay : await Bun.file(values.replay).text()
    await replay(await input(raw, legacy))
    if (!process.exitCode) console.log('Relay: identical replay in fresh processes')
    return
  }
  const lane = legacy ?? values.lane
  check(lanes.includes(lane) && !(legacy && values.lane !== undefined) && (lane === 'history' || values.steps === undefined))
  for (const value of [values.start, values.seeds, values.steps]) if (value !== undefined) check(/^(0|[1-9]\d*)$/.test(value))
  const start = Number(values.start ?? 0), seeds = Number(values.seeds ?? (lane === 'campaign' ? 1000 : 1))
  const steps = Number(values.steps ?? 64)
  check(seeds > 0 && start + seeds <= 2 ** 32 && steps > 0 && steps <= 8192)
  using workers = pair()
  for (let seed = start; seed < start + seeds; seed++) {
    const actions = await generate(lane, seed, steps)
    check(isDeepStrictEqual(actions, await generate(lane, seed, steps)))
    const record = await validate({ version: 1, revision, lane, seed, actions, property: null })
    record.property = await workers.compare(record)
    if (!record.property) continue
    const file = `${lane}-${seed}.json`
    await Bun.write(file, JSON.stringify(record))
    console.error(`Replay: bun runtime/replay.mjs --replay ${file}`)
    const minimal = await validate({ ...record, actions: await shrink(record, workers) })
    using fresh = pair()
    if (await fresh.compare(minimal) === record.property) await Bun.write(file, JSON.stringify(minimal))
    else console.error('Unstable failure; retained original input')
    process.exitCode = 1
    return
  }
  console.log(`Relay ${lane}: ${seeds} seeds starting at ${start}, identical traces across processes`)
}

export async function main(legacy) {
  try { await cli(legacy) }
  catch {
    console.error('Invalid replay or incomplete simulation')
    process.exitCode = 1
  }
}

if (import.meta.main) {
  if (process.send) process.on('message', async record => process.send(await observe(record)))
  else await main()
}
