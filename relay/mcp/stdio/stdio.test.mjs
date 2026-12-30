import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mock } from 'bun:test'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import '../../plugins/wasm-loader.mjs'

// Use Bun processes in place of the Cloudflare runtime. The actual Worker methods,
// protocol parser, child program and stdin/stdout pipes run on every invocation.
class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env } }
mock.module('cloudflare:workers', () => ({ WorkerEntrypoint, DurableObject: class extends WorkerEntrypoint {} }))
const { default: Service, Sandbox } = await import('../../runtime/dist/stdio.mjs')
const { legacyHost } = await import('../../runtime/world-host.mjs')

test('both allowlists gate launch; discovery, call and failure each close their pipes', async () => {
  const image = process.env.RELAY_STDIO_TEST_IMAGE
  const argv = image ? ['bun', '/opt/relay/demo.mjs'] : [process.execPath, `${import.meta.dirname}/demo.mjs`]
  const closed = []
  let launches = 0
  const SANDBOX = {
    newUniqueId: () => ++launches,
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
  const connect = server => ({ type: 'connect', name: 'Local', target: { type: 'stdio', server, command: 'ignored' } })
  const servers = ['constructor', 'bun -e bad']
  const configured = { MCP_STDIO: service, MCP_STDIO_SERVERS: ['demo'] }
  for (const [env, visible] of [
    [{}, []], [{ MCP_STDIO: service }, []], [{ MCP_STDIO_SERVERS: ['demo'] }, []],
    [{ ...configured, RELAY_FIXTURES: '1' }, []], [{ ...configured, MCP_STDIO_SERVERS: servers }, servers],
  ]) {
    using denied = legacyHost({ env }, {}, [])
    assert.deepEqual((await denied.request('state')).mcp.servers, visible)
    for (const server of ['demo', ...servers]) await denied.request('mcp', connect(server), 400)
    assert.deepEqual((await denied.request('state')).mcp.connections, [])
    assert.equal(launches, 0)
  }
  for (const name of servers) await assert.rejects(service.call(name, 'echo', {}), /Unknown stdio/)
  assert.equal(launches, 0)
  using world = legacyHost({ env: configured }, {}, [])
  await world.request('mcp', connect('demo'))
  assert.deepEqual(closed, [1])
  const [{ id: connectionId, tools: [tool] }] = (await world.request('state')).mcp.connections
  assert.equal(tool.name, 'echo')
  assert.equal(tool.readOnly, true)
  assert.deepEqual(tool.inputSchema.required, ['text'])
  const text = '$(echo not-a-command);\n' + '🏕️'.repeat(12000)
  const action = { connectionId, botId: 'scout', tool: 'echo' }
  await world.request('mcp', { type: 'call', ...action, args: { text } }, 400)
  assert.equal(launches, 1)
  await world.request('mcp', { type: 'grant', ...action, mode: 'auto' })
  await world.restart()
  const { request } = await world.request('mcp', { type: 'call', ...action, args: { text } })
  assert.equal(request.result, text)
  assert.deepEqual(closed, [1, 2])
  // Only the service RPC can deliver an unknown method to a real child.
  await assert.rejects(service.call('demo', 'unknown', {}), /MCP request failed/)
  assert.deepEqual(closed, [1, 2, 3])
})
