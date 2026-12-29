import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { registerHooks } from 'node:module'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import { servers, stdioTransport } from './index.ts'

// Use Node processes in place of the Cloudflare runtime. The actual Worker methods,
// protocol parser, child program and stdin/stdout pipes run on every invocation.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`
        export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env } }
        export class DurableObject extends WorkerEntrypoint {}`) }
    }
    return next(specifier === '../transport/protocol' ? specifier + '.ts' : specifier, context)
  },
})
const { default: Service, Sandbox } = await import('./service.ts')
hooks.deregister()

test('without configuration Relay starts no server; both allowlists apply before launch', async () => {
  assert.deepEqual(servers({}), [])
  const target = { type: 'stdio', server: 'demo' }
  await assert.rejects(stdioTransport({}).list(target), /Unknown stdio/)
  const service = new Service({}, { SERVERS: { demo: ['node', 'demo.mjs'] } })
  const env = { MCP_STDIO: service, MCP_STDIO_SERVERS: ['constructor', 'node -e bad'] }
  await assert.rejects(stdioTransport(env).list(target), /Unknown stdio/)
  for (const server of servers(env)) {
    await assert.rejects(stdioTransport(env).call({ ...target, server }, 'echo', {}), /Unknown stdio/)
  }
})

test('real stdio discovery, call and failure each shut down their own process', async () => {
  const image = process.env.RELAY_STDIO_TEST_IMAGE
  const argv = image ? ['node', '/opt/relay/demo.mjs'] : [process.execPath, `${import.meta.dirname}/demo.mjs`]
  const closed = []
  const SANDBOX = {
    newUniqueId: () => crypto.randomUUID(),
    get(id) {
      let child, exited
      const container = {
        images: { stdio: 'test' },
        start(options) { assert.deepEqual(options, { image: 'test', enableInternet: false }) },
        exec(cmd, { signal }) {
          assert.deepEqual(cmd, argv)
          const [bin, ...args] = image ? ['docker', 'run', '--init', '--rm', '--network', 'none', '-i', image, ...cmd] : cmd
          child = spawn(bin, args, { signal, stdio: ['pipe', 'pipe', 'ignore'] })
          exited = once(child, 'close')
          return { stdin: Writable.toWeb(child.stdin), stdout: Readable.toWeb(child.stdout) }
        },
        async destroy() {
          child.kill()
          await exited
          closed.push(id)
        },
      }
      return new Sandbox({ container })
    },
  }
  const service = new Service({}, { SANDBOX, SERVERS: { demo: argv } })
  const transport = stdioTransport({ MCP_STDIO: service, MCP_STDIO_SERVERS: ['demo'] })
  const target = { type: 'stdio', server: 'demo', command: 'ignored' }
  const [tool] = await transport.list(target)
  assert.equal(tool.name, 'echo')
  assert.equal(tool.readOnly, true)
  assert.deepEqual(tool.inputSchema.required, ['text'])
  const text = '$(echo not-a-command);\n' + '🏕️'.repeat(12000)
  assert.equal(await transport.call(target, 'echo', { text }), text)
  await assert.rejects(transport.call(target, 'unknown', {}), /MCP request failed/)
  assert.equal(new Set(closed).size, 3)
})
