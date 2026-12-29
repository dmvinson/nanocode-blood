import type { Plugin, ProviderEvent, ProviderInput } from '../contract'
import type { Args, RequestRecord } from '../mcp/types'
import type { ProviderEnv } from './credentials'
export { RelayCredentials, credentialRequest, type ProviderEnv } from './credentials'

async function* events(response: Response) {
  if (!response.body) throw new Error('Empty event stream')
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop()!
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
      if (data === '[DONE]') return
      if (data) yield JSON.parse(data)
    }
  }
}

type GrantedTool = NonNullable<ProviderInput['tools']>[number]
type Invoke = (tool: GrantedTool, args: Args) => Promise<Pick<RequestRecord, 'status' | 'result'>>

async function toolReply(invoke: Invoke, tool: GrantedTool, args: Args): Promise<ProviderEvent> {
  const { status, result } = await invoke(tool, args)
  const text = status === 'completed' ? result || 'Tool completed.'
    : status === 'pending' ? `Review ${tool.name} in Approvals before it runs.`
    : `${tool.name}: ${status}. Check Approvals before retrying.`
  return { type: 'delta', text: `\n\n${text}` }
}

interface Provider extends Plugin {
  stream(input: ProviderInput, env: ProviderEnv, signal: AbortSignal, invoke: Invoke): AsyncIterable<ProviderEvent>
}

const fixtures: Provider = {
  id: 'fixtures', version: '1.0.0', access: [], commands: ['model.stream'], events: ['delta', 'pack.create'],
  async *stream(input, _env, signal, invoke) {
    signal.throwIfAborted()
    const match = /^(weather|post note)[: ]+(.+)$/i.exec(input.prompt.trim())
    if (match) {
      const name = match[1].toLowerCase().replace(' ', '_')
      const tool = input.tools?.find(t => t.name === name)
      if (tool) yield await toolReply(invoke, tool, name === 'weather' ? { city: match[2] } : { text: match[2] })
      else yield { type: 'delta', text: 'This tool is not enabled in this chat.' }
      return
    }
    const pack = /\bpack(?:ing)?\s+list\b/i.test(input.prompt)
    for (const text of pack ? ['Your packing list ', 'is ready.'] : ['I can help ', 'plan your trip.']) {
      await new Promise(resolve => setTimeout(resolve, 80))
      signal.throwIfAborted()
      yield { type: 'delta', text }
    }
    signal.throwIfAborted()
    if (pack) yield { type: 'pack.create' }
  },
}

const chatgpt: Provider = {
  id: 'chatgpt', version: '1.0.0', access: ['chatgpt.subscription'], commands: ['model.stream'],
  events: ['delta', 'pack.create'], stream: streamChatGPT,
}

export function providerFor(env: ProviderEnv): Provider {
  return env.RELAY_FIXTURES === '1' ? fixtures : chatgpt
}

async function* streamChatGPT(input: ProviderInput, env: ProviderEnv, signal: AbortSignal, invoke: Invoke): AsyncIterable<ProviderEvent> {
  signal.throwIfAborted()
  const token = await env.CREDENTIALS?.getByName('chatgpt').accessToken()
  if (!token) throw new Error('Connect ChatGPT to continue')
  const tools = new Map((input.tools ?? []).map((tool, i) => [`mcp_${i}`, tool]))
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST', signal, redirect: 'manual',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      model: 'gpt-6.3-astra', stream: true, store: false,
      instructions: 'You are a Relay assistant. Use create_pack_list when asked to create a packing list.',
      input: [
        { role: 'user', content: JSON.stringify({ bot: input.bot, context: input.context }) },
        { role: 'user', content: input.prompt },
      ],
      parallel_tool_calls: false,
      tools: [{ type: 'function', name: 'create_pack_list', description: 'Create a packing list in Relay.',
        strict: true, parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] } },
        ...Array.from(tools, ([name, t]) => ({ type: 'function', name, strict: false,
          description: `${t.connection} / ${t.name}: ${t.description}`, parameters: t.inputSchema }))],
    }),
  })
  if (!response.ok) throw new Error(`ChatGPT request failed (${response.status})`)
  let text = false
  for await (const event of events(response)) {
    signal.throwIfAborted()
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta) {
      text = true
      yield { type: 'delta', text: event.delta }
    } else if (event.type === 'response.completed') {
      // Do not dispatch a partial call if the stream fails or is cancelled.
      const calls = event.response.output.filter((item: { type: string }) => item.type === 'function_call')
      if (calls.length > 1) throw new Error('Unexpected parallel calls')
      const call = calls[0]
      if (call?.name === 'create_pack_list' && /^\s*\{\s*\}\s*$/.test(call.arguments)) {
        yield { type: 'pack.create' }
        if (!text) yield { type: 'delta', text: 'Your packing list is ready.' }
      } else if (call) {
        const tool = tools.get(call.name)
        if (!tool) throw new Error('Invalid ChatGPT tool call')
        yield await toolReply(invoke, tool, JSON.parse(call.arguments))
      } else if (!text) throw new Error('Empty ChatGPT reply')
      return
    } else if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) break
  }
  throw new Error('Incomplete ChatGPT reply')
}

export async function readExecutor(env: ProviderEnv): Promise<string> {
  if (env.RELAY_FIXTURES === '1') return 'Things: 2 pending Big Sur tasks.'
  if (!env.EXECUTOR_TOKEN) throw new Error('Connect Executor to continue')
  const version = '2026-07-28'
  const response = await fetch('https://mcp.executor.sh/mcp', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: {
      authorization: `Bearer ${env.EXECUTOR_TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version, 'MCP-Method': 'tools/call', 'MCP-Name': 'call',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} },
      name: 'call', arguments: { calls: { path: 'tools["things-cloud"].things_find_tasks', input: { contains_text: 'Big Sur', status: 'pending' } } },
    } }),
  })
  if (!response.ok) throw new Error(`Executor read failed (${response.status})`)
  let rpc
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    for await (const message of events(response)) {
      if (message.id === 1) { rpc = message; break }
    }
  } else rpc = await response.json()
  const result = rpc?.result
  const data = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? 'null')
  const execution = data?.execution
  const call = execution?.value
  const tasks = call?.value
  if (rpc?.id !== 1 || result?.isError || data?.status !== 'completed' || !execution?.ok || execution.truncated || !call?.ok || !Array.isArray(tasks)) {
    throw new Error('Executor read failed')
  }
  return `Things: ${tasks.length} pending Big Sur task${tasks.length === 1 ? '' : 's'}.`
}
