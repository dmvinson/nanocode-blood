import { isDeepStrictEqual } from 'node:util'
import { blood, inventory } from './inventory.mjs'
import { check, legacyHost } from './world-host.mjs'
import { rejects } from 'node:assert/strict'
import { run, schedule } from './world.mjs'

const names = ['FaultSite', 'Phase', 'WorldAction'].map(name => `relay.schedules.${name}`)
const enums = new Map(blood(import.meta.dirname, 'show', ...names).items.map(({ name, text }) => [name, inventory(name, text)]))
const [sites, phases, actions] = names.map(name => enums.get(name))
const seed = 5
const { coverage: empty, ...control } = await run(seed, [])
check(isDeepStrictEqual({ ...control, coverage: empty }, await run(seed, [])), 'unstable no-fault control')
const { coverage: zero, ...baseline } = await run(seed, [{ site: 'jitter', variant: 0 }])
check(isDeepStrictEqual(control, baseline) && !zero.eligible.length && !zero.observed.length, 'zero jitter counted as a fault')
const masked = await run(seed, [{ site: 'permission', variant: 1 }, { site: 'lostWriteReply', variant: 1 }])
check(masked.coverage.requested.includes('lostWriteReply') && !masked.coverage.eligible.includes('lostWriteReply') &&
  isDeepStrictEqual(masked.coverage.observed, ['permission']), 'blocked write counted as lost response')

// Break each injector independently without changing the Blood request.
for (const [name, change] of [['delay', { delayMs: 0 }], ['reorder', { reorder: false }]]) {
  const broken = (upstream, inject, trace) => legacyHost(upstream, { ...inject, ...change }, trace)
  await rejects(run(seed, [{ site: 'jitter', variant: 9 }], undefined, broken),
    { code: 'INVARIANT', message: `Missing fault witness: ${name}` })
}

// Every site must be reachable from a tape and change an actual observation
// in isolation. The result excludes the input schedule and injection flags.
const sampled = new Set()
for (let i = 0; i < 64; i++) {
  const { coverage } = await run(i)
  for (const name of coverage.observed) sampled.add(name)
}
check(isDeepStrictEqual(new Set([...sites].filter(site => site !== 'jitter').concat('delay', 'reorder')), sampled),
  'sampled campaigns missed a fault witness')
for (const seed of [3, 4, 5]) {
  const { coverage: unused, ...control } = await run(seed, [])
  for (const site of sites) {
    const choices = site === 'permission' ? [0, 1, 2] : site === 'jitter' ? [2, 8, 9] : ['publish', 'dispatch'].includes(site) ? [0, 1] : [9]
    for (const variant of choices) {
      const faults = [{ site, variant }]
      const plan = schedule(seed, faults)
      const result = await run(seed, faults)
      const { coverage, ...actual } = result
      const expected = site === 'jitter' ? (variant < 8 ? ['delay'] : ['delay', 'reorder']) : [site]
      check(isDeepStrictEqual(coverage.observed, expected), `Missing fault witness: ${site}/${variant}`)
      check(!isDeepStrictEqual(control, actual), `No observable effect: ${site}/${variant}`)
      check(isDeepStrictEqual(result, await run(seed, faults)), `Unstable fault: ${site}/${variant}`)
      for (const phase of plan.phases) phases.delete(phase)
      for (const { action } of [...plan.send, ...plan.retry, ...plan.approval]) actions.delete(action)
    }
  }
}
check(!phases.size && !actions.size, `Unexercised scheduler operations: ${[...phases, ...actions]}`)
const legacy = await run(seed, [105])
check(isDeepStrictEqual(legacy, await run(seed, [{ site: 'permission', variant: 6 }])) &&
  isDeepStrictEqual(legacy.coverage.observed, ['permission']),
  'build 8 handshake replay drifted')
console.log(`Relay: ${sites.size} fault sites changed observable behavior and replayed identically`)
