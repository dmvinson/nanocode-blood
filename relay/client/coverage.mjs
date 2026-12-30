import { execFileSync } from 'node:child_process'
import { blood, inventory } from '../runtime/inventory.mjs'
import { isDeepStrictEqual } from 'node:util'
import { dlopen, suffix } from 'bun:ffi'
import { bind, projection, clientStep } from './web/view.mjs'
import { check, legacyHost } from '../runtime/world-host.mjs'
import { syntheticUpstream } from '../provider/upstream.mjs'
import { exercise } from './commands.sim.mjs'
import { oauth } from './oauth.sim.mjs'
import { transcript } from './transcript.sim.mjs'

const module = await WebAssembly.compile(await Bun.file(`${import.meta.dirname}/dist/view.wasm`).arrayBuffer())
const domains = WebAssembly.Module.exports(module).map(e => e.name)
  .filter(name => name.startsWith('relay_') && !['relay_view', 'relay_sync', 'relay_diagnostic_hint'].includes(name))
  .map(name => name.slice(6)).sort()
const symbols = blood(import.meta.dirname, 'map', 'relay.view', '--kind', 'type', '--all', '--names')
  .filter(t => t.kind === 'enum' && /(?:Event|Action|Capability)$/.test(t.name)).map(t => t.name)
symbols.push('relay.protocol.ClientCommand', 'relay.view.RowKind')
const variants = new Map(blood(import.meta.dirname, 'show', ...symbols).items.map(({ name, text }) =>
  [name.split('.').at(-1), inventory(name, text)]))
check(variants.size === symbols.length && variants.has('ClientCommand'), 'Incomplete client inventory')
const enums = [...variants.keys()]
const declared = enums.filter(name => name.endsWith('Event')).map(name => name.slice(0, -5).toLowerCase()).sort()
check(domains.length && isDeepStrictEqual(domains, declared),
  `Client event domains (${declared}) differ from Wasm exports (${domains})`)
const commands = variants.get('ClientCommand')
const expected = new Set(commands)
const rows = variants.get('RowKind')
for (const kind of rows) expected.add(`row:${kind}`)
const journeys = new Map()
for (const kind of ['Action', 'Capability']) {
  for (const name of enums.filter(n => n.endsWith(kind))) {
    const domain = name.slice(0, -kind.length).toLowerCase()
    check(domains.includes(domain), `Missing event domain for ${name}`)
    for (const tag of variants.get(name)) expected.add(`${domain}:${kind.toLowerCase()}:${tag}`)
  }
}
for (const domain of domains) {
  const tags = variants.get(`${domain[0].toUpperCase()}${domain.slice(1)}Event`)
  for (const tag of tags) expected.add(`${domain}:${tag}`)
  const { journey } = await import(`./${domain}.sim.mjs`)
  journeys.set(domain, journey)
}

const seeds = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [42, 43]
check(seeds.every(s => Number.isSafeInteger(s) && s >= 0), 'Expected unsigned client seeds')

async function replay(exports, call) {
  const seen = new Set(), trace = []
  const names = new Map([...domains, 'view', 'sync', 'diagnostic_hint'].map(d => [exports[`relay_${d}`], d]))
  // Observe the actual ABI, including calls made inside storage, composer and
  // diagnostics. Keep only a fingerprint of the inputs and outputs for parity.
  const digest = new Bun.CryptoHasher('sha256')
  const view = bind(exports, (render, input) => {
    const domain = names.get(render)
    const output = call(render, input)
    digest.update(JSON.stringify([domain, input, output]))
    if (domain === 'view') {
      for (const row of [...output.inbox, ...output.rows]) {
        check(rows.has(row.kind), `Unknown projected row: ${row.kind}`)
        seen.add(`row:${row.kind}`)
      }
    }
    if (domains.includes(domain)) {
      const tags = [input.event]
      if (typeof input.action === 'string') tags.push(`action:${input.action}`)
      const effect = output.effect ?? output.storage
      if (effect !== undefined) tags.push(`capability:${effect}`)
      for (const tag of tags) {
        const key = `${domain}:${tag}`
        check(expected.has(key), `Undeclared ${key}`)
        seen.add(key)
      }
    }
    return output
  })
  for (const seed of seeds) {
    let domain = 'transcript'
    try {
      await transcript(view, trace, seed)
      for (const [name, journey] of journeys) {
        domain = name
        const upstream = syntheticUpstream('chatgpt', name === 'transport' ? [{ chunks: ['Published'] }] : [])
        using session = legacyHost(upstream, {}, trace)
        await session.drain()
        await journey((input, want) => {
          const output = clientStep(name, input)
          const effect = output.effect ?? output.storage
          if (want !== undefined) check(effect === want, `${name}:${input.event}: expected ${want}, got ${effect}`)
          return output
        }, view, session, seed)
        upstream.assertDone()
      }
    } catch (cause) {
      throw new Error(`Client ${domain}: bun client/coverage.mjs ${seed}`, { cause })
    }
  }
  // Make lexical KV order disagree with creation order on the frozen clock.
  let serial = 0xffffffffffff
  using world = legacyHost(syntheticUpstream('chatgpt', []), {}, trace, {
    uuid: () => `00000000-0000-4000-8000-${(serial--).toString(16)}`,
  })
  await world.drain()
  await exercise(world, view, (op, state, input) => {
    seen.add(op)
    trace.push([op, state, { ...input, after: state }])
  })
  trace.push(['mcp.setup', null, await oauth(view, trace)])
  trace.push(['ABI', digest.digest('hex')])
  const missing = [...expected].filter(op => !seen.has(op))
  check(!missing.length, `Missing DST coverage: ${missing.join(', ')}`)
  return trace
}

function wasmReplay() {
  const { exports } = new WebAssembly.Instance(module)
  exports.__wasm_call_ctors()
  return replay(exports, projection(exports))
}
const baseline = await wasmReplay()
check(isDeepStrictEqual(baseline, await wasmReplay()), 'Client action replay diverged')

// Supply both renderer checks with the exact input that offered each command.
// Never serve these snapshots with the production assets.
const cases = Object.fromEntries([...commands, 'mcp.setup'].map(op => {
  const input = baseline.find(([name]) => name === op)?.[2]
  check(input?.after?.revision > input?.state?.revision, `No renderer transition for ${op}`)
  return [op, input]
}))
{
  using live = legacyHost({}, {}, [])
  await live.drain()
  const state = await live.request('state')
  const { state: connected, connection } = cases.refresh
  cases['tool.search'] = { state: connected, connection, page: 'inspect', thread: 'scout' }
  for (const [op, page] of Object.entries({ 'app.request': 'apps',
    'chat.search': 'inbox', 'chat.media': 'chat', 'account.manage': 'settings', 'account.logout': 'settings',
    'notification.settings': 'settings', 'diagnostics': 'settings' })) cases[op] = { state, page, thread: 'scout' }
}
await Bun.write(`${import.meta.dirname}/.blood/controls.json`, JSON.stringify(cases))

// Replay through the same C ABI as Swift, including the size-query retry.
// Never place the host library in the directory served by the Worker.
const path = `${import.meta.dirname}/.blood/client-replay.${suffix}`
execFileSync('blood', ['build', 'relay.view', '--emit', 'cdylib', '--opt', 'z', '-o', path], {
  cwd: import.meta.dirname, stdio: 'inherit',
})
const abi = { args: ['ptr', 'usize', 'ptr', 'usize'], returns: 'i32' }
const native = dlopen(path, Object.fromEntries(['view', 'sync', 'diagnostic_hint', ...domains].map(d => [`relay_${d}`, abi])))
try {
  const result = await replay(native.symbols, (render, request) => {
    const input = Buffer.from(JSON.stringify(request))
    let out = Buffer.alloc(128)
    let n = render(input, input.length, out, out.length)
    if (n > out.length) {
      out = Buffer.alloc(n)
      n = render(input, input.length, out, out.length)
    }
    check(n > 0 && n <= out.length, 'Invalid native projection')
    return JSON.parse(out.toString('utf8', 0, n))
  })
  check(isDeepStrictEqual(baseline, result), 'Native and Wasm client traces differ')
} finally {
  native.close()
}
const capabilities = [...expected].filter(key => key.includes(':capability:')).length
console.log(`Relay client: ${rows.size} component kinds, ${commands.size} commands, ${expected.size - rows.size - commands.size - capabilities} events/actions and ${capabilities} capabilities replayed on Wasm and native`)
