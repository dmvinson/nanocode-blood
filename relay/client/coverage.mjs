import { execFileSync } from 'node:child_process'
import { blood, inventory } from '../runtime/inventory.mjs'
import { isDeepStrictEqual } from 'node:util'
import { dlopen, suffix } from 'bun:ffi'
import { bind, load, clientStep } from './web/view.mjs'
import { check, host, legacyHost } from '../runtime/world-host.mjs'
import { exercise } from './commands.sim.mjs'
import { oauth } from './oauth.sim.mjs'

const module = await WebAssembly.compile(await Bun.file(`${import.meta.dirname}/dist/view.wasm`).arrayBuffer())
const domains = WebAssembly.Module.exports(module).map(e => e.name)
  .filter(name => name.startsWith('relay_') && !['relay_view', 'relay_sync', 'relay_diagnostic_hint'].includes(name))
  .map(name => name.slice(6)).sort()
const symbols = blood(import.meta.dirname, 'map', 'relay.view', '--kind', 'type', '--all', '--names')
  .filter(t => t.kind === 'enum' && /(?:Event|Action|Capability)$/.test(t.name)).map(t => t.name)
symbols.push('relay.protocol.RowCommand')
const variants = new Map(blood(import.meta.dirname, 'show', ...symbols).items.map(({ name, text }) =>
  [name.split('.').at(-1), inventory(name, text)]))
check(variants.size === symbols.length && variants.has('RowCommand'), 'Incomplete client inventory')
const enums = [...variants.keys()]
const declared = enums.filter(name => name.endsWith('Event')).map(name => name.slice(0, -5).toLowerCase()).sort()
check(domains.length && isDeepStrictEqual(domains, declared),
  `Client event domains (${declared}) differ from Wasm exports (${domains})`)
const commands = variants.get('RowCommand')
const expected = new Set(commands)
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

async function replay(view) {
  const seen = new Set(), trace = []
  // Make lexical KV order disagree with creation order on the frozen clock.
  let serial = 0xffffffffffff
  using world = host({ env: { RELAY_FIXTURES: '1' } }, {}, trace, {
    uuid: () => `00000000-0000-4000-8000-${(serial--).toString(16)}`,
  })
  await world.drain()
  for (const [domain, journey] of journeys) {
    await journey((input, want) => {
      const output = clientStep(domain, input)
      const key = `${domain}:${input.event}`
      check(expected.has(key), `Undeclared ${key}`)
      seen.add(key)
      // An emitted effect only earns coverage when a journey predicts it.
      const effect = output.effect ?? output.storage
      if (effect !== undefined || want !== undefined) {
        const capability = `${domain}:capability:${effect}`
        check(expected.has(capability), `Undeclared ${capability}`)
        if (want !== undefined) {
          check(effect === want, `${key}: expected ${want}, got ${effect}`)
          seen.add(capability)
        }
      }
      if (typeof input.action === 'string') {
        const action = `${domain}:action:${input.action}`
        check(expected.has(action), `Undeclared ${action}`)
        seen.add(action)
      }
      trace.push(structuredClone([domain, input, output]))
      return output
    }, view)
  }
  await exercise(world, view, (op, state, input) => {
    seen.add(op)
    trace.push([op, state, input])
  })
  await oauth(view, trace)
  const missing = [...expected].filter(op => !seen.has(op))
  check(!missing.length, `Missing DST coverage: ${missing.join(', ')}`)
  return trace
}

const baseline = await replay(await load(module))
check(isDeepStrictEqual(baseline, await replay(await load(module))), 'Client action replay diverged')

// Supply both renderer checks with the exact input that offered each command.
// Never serve these snapshots with the production assets.
const cases = Object.fromEntries([...commands].map(op => {
  const input = baseline.find(([name]) => name === op)?.[2]
  check(input?.state, `No renderer case for ${op}`)
  return [op, input]
}))
{
  using live = legacyHost({}, {}, [])
  await live.drain()
  const state = await live.request('state')
  for (const [op, page] of Object.entries({ 'mcp.setup': 'connections', 'app.search': 'apps',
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
  const view = bind(native.symbols, (render, request) => {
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
  check(isDeepStrictEqual(baseline, await replay(view)), 'Native and Wasm client traces differ')
} finally {
  native.close()
}
const capabilities = [...expected].filter(key => key.includes(':capability:')).length
console.log(`Relay client: ${commands.size} commands, ${expected.size - commands.size - capabilities} events/actions and ${capabilities} capabilities replayed on Wasm and native`)
