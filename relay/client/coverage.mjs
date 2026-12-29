import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { dlopen, suffix } from 'bun:ffi'
import { bind, load, clientStep } from './web/view.mjs'
import { check, host } from '../runtime/world-host.mjs'
import { exercise } from './commands.sim.mjs'

// Ask the compiler for the actual declaration, not a second list of action
// names in the driver. Refuse new syntax rather than silently skipping it.
function blood(...args) {
  return JSON.parse(execFileSync('blood', [...args, '--json'], {
    cwd: import.meta.dirname, encoding: 'utf8',
  }))
}

function inventory(name) {
  const { text } = blood('show', `relay.view.${name}`)
  const body = text.slice(text.indexOf('{') + 1, text.lastIndexOf('}')).replaceAll(/\/\/[^\n]*/g, '')
  const tags = new Set()
  for (const arm of body.split(',').filter(s => s.trim())) {
    const match = arm.trim().match(/^@std\.Json\(\s*rename:\s*"([\w.-]+)"\s*\)\s+\w+$/)
    check(match && !tags.has(match[1]), `Expected a unique JSON name on every ${name} variant`)
    tags.add(match[1])
  }
  check(tags.size > 0, `Empty ${name} declaration`)
  return tags
}

const module = await WebAssembly.compile(await Bun.file(`${import.meta.dirname}/dist/view.wasm`).arrayBuffer())
const domains = WebAssembly.Module.exports(module).map(e => e.name)
  .filter(name => name.startsWith('relay_') && !['relay_view', 'relay_sync', 'relay_diagnostic_hint'].includes(name))
  .map(name => name.slice(6)).sort()
const enums = blood('map', 'relay.view', '--kind', 'type', '--all', '--names')
  .filter(t => t.kind === 'enum').map(t => t.name.slice('relay.view.'.length))
const declared = enums.filter(name => name.endsWith('Event')).map(name => name.slice(0, -5).toLowerCase()).sort()
check(domains.length && isDeepStrictEqual(domains, declared),
  `Client event domains (${declared}) differ from Wasm exports (${domains})`)
const commands = inventory('RowCommand')
const expected = new Set(commands)
const journeys = new Map()
for (const name of enums.filter(n => n.endsWith('Action'))) {
  const domain = name.slice(0, -6).toLowerCase()
  check(domains.includes(domain), `Missing event domain for ${name}`)
  for (const tag of inventory(name)) expected.add(`${domain}:action:${tag}`)
}
for (const domain of domains) {
  const tags = inventory(`${domain[0].toUpperCase()}${domain.slice(1)}Event`)
  for (const tag of tags) expected.add(`${domain}:${tag}`)
  const { journey } = await import(`./${domain}.sim.mjs`)
  journeys.set(domain, journey)
}

async function replay(view) {
  const seen = new Set(), trace = []
  using world = host({ env: { RELAY_FIXTURES: '1' } }, new Map(), trace)
  await world.drain()
  for (const [domain, journey] of journeys) {
    await journey(input => {
      const output = clientStep(domain, input)
      const key = `${domain}:${input.event}`
      check(expected.has(key), `Undeclared ${key}`)
      seen.add(key)
      if (typeof input.action === 'string') {
        const action = `${domain}:action:${input.action}`
        check(expected.has(action), `Undeclared ${action}`)
        seen.add(action)
      }
      trace.push(structuredClone([domain, input, output]))
      return output
    }, view)
  }
  await exercise(world, view, (op, state) => {
    seen.add(op)
    trace.push([op, state])
  })
  const missing = [...expected].filter(op => !seen.has(op))
  check(!missing.length, `Missing DST coverage: ${missing.join(', ')}`)
  return trace
}

const baseline = await replay(await load(module))
check(isDeepStrictEqual(baseline, await replay(await load(module))), 'Client action replay diverged')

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
console.log(`Relay client: ${commands.size} commands and ${expected.size - commands.size} events/actions replayed on Wasm and native`)
