// Synthetic HTTP peers only. Relay still builds the requests, parses the streams,
// checks grants and resumes the model from its persisted continuation.
export const accounts = ['zen', 'anthropic', 'chatgpt']
export const models = ['zen:glm-5.3', 'anthropic:claude-sonnet-5-5', 'gpt-6.3-astra']
export const endpoints = ['https://opencode.ai/inference/openai/v1/chat/completions', 'https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/responses']

// Miniflare may coalesce chunks across its HTTP bridge. Split inside the Worker
// so the real SSE reader sees the scheduled byte boundaries on every replay.
export function installStreamSplits(seed) {
  const outbound = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (...args) => {
    const response = await outbound(...args)
    if (!response.headers.has('x-sim-split')) return response
    const split = Number(response.headers.get('x-sim-split'))
    const bytes = new Uint8Array(await response.arrayBuffer())
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length;) {
        const size = [bytes.length, 1, 1 + ((seed + i) % 17), bytes[i] === 13 ? 1 : Math.max(1, bytes.indexOf(13, i) - i)][split]
        controller.enqueue(bytes.subarray(i, i + size))
        i += size
      }
      controller.close()
    } }), response)
  }
}

export function frames(provider, id, name, args, text) {
  const chunks = Array.isArray(text) ? text : [text]
  if (provider === 0) {
    const choice = (delta, finish_reason) => ({ choices: [{ delta, finish_reason }] })
    return name ? [choice({ tool_calls: [{ index: 0, id, function: { name, arguments: args.slice(0, 4) } }] }),
      choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(4) } }] }), choice({}, 'tool_calls')]
      : [...chunks.map(content => choice({ content })), choice({}, 'stop')]
  }
  if (provider === 1) return [
    { type: 'message_start' },
    { type: 'content_block_start', index: 0, content_block: name ? { type: 'tool_use', id, name, input: {} } : { type: 'text', text: '' } },
    ...(name ? [{ type: 'input_json_delta', partial_json: args }] : chunks.map(text => ({ type: 'text_delta', text })))
      .map(delta => ({ type: 'content_block_delta', index: 0, delta })),
    { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: name ? 'tool_use' : 'end_turn' } },
    { type: 'message_stop' },
  ]
  return [...(name ? [{ type: 'response.function_call_arguments.delta', delta: args }] : chunks.map(delta => ({ type: 'response.output_text.delta', delta }))),
    { type: 'response.completed', response: { output: name ? [{ type: 'function_call', namespace: 'relay', call_id: id, name, arguments: args }] : [] } }]
}

const url = 'https://notes.test/mcp'
const note = { name: 'post_note', description: 'Post a note', annotations: { readOnlyHint: false },
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } }

const defaultReplies = [
  { tool: 'Notes / post_note', id: 'post', args: '{"text":"Trip"}', unavailable: 'Tool unavailable.' },
  { callId: 'post', echo: true },
]

// One entry per authorized model request. Optional prompt, callId and result
// expectations are exact. Reply with {chunks:['a','b']}, {tool,id,args}, or
// {status:429}. truncate omits the terminal event after the scripted deltas.
// hold pauses before headers, or after N text deltas with after:N. Each name
// is single-use. Wait for held(name) before release(name).
export function syntheticUpstream(account = 'chatgpt', replies = defaultReplies) {
  const script = structuredClone(replies)
  const gates = new Map()
  for (const { hold } of script) {
    if (!hold) continue
    if (gates.has(hold)) throw new Error('Duplicate model barrier')
    gates.set(hold, { reached: Promise.withResolvers(), resume: Promise.withResolvers() })
  }
  function gate(name) {
    if (!gates.has(name)) throw new Error('Unknown model barrier')
    return gates.get(name)
  }
  async function pause(name, signal) {
    const { reached, resume } = gate(name)
    signal.throwIfAborted()
    signal.addEventListener('abort', resume.resolve, { once: true })
    reached.resolve()
    await resume.promise
    signal.removeEventListener('abort', resume.resolve)
    signal.throwIfAborted()
  }
  let cursor = 0
  function assertDone() {
    if (cursor !== script.length) throw new Error(`Unused model replies after request ${cursor}`)
  }
  const provider = accounts.indexOf(account)
  if (provider < 0) throw new Error('Unknown simulation account')
  const model = models[provider]
  const key = `fake-${account}`
  const calls = []
  const server = { type: 'connect', name: 'Notes', target: { type: 'http', url, auth: { type: 'bearer', token: 'fake-notes' } } }
  const env = account === 'chatgpt' ? { CREDENTIALS: { getByName: () => ({ accessToken: async () => key }) } } : {}

  async function fetch(input, init) {
    const req = new Request(input, init)
    req.signal.throwIfAborted()
    if (req.method !== 'POST' || ![url, endpoints[provider]].includes(req.url)) throw new Error('Unexpected outbound request')
    const body = await req.json()
    if (req.url === url) {
      const { method, id, params } = body
      if (req.headers.get('authorization') !== 'Bearer fake-notes') return new Response(null, { status: 401 })
      calls.push(method)
      const reply = result => Response.json({ jsonrpc: '2.0', id, result })
      if (method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} },
        serverInfo: { name: 'Notes', version: '1' } })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list') return reply({ tools: [note] })
      if (method === 'tools/call' && params.name === note.name && JSON.stringify(params.arguments) === '{"text":"Trip"}') {
        return reply({ content: [{ type: 'text', text: 'Posted Trip.' }] })
      }
      throw new Error('Unexpected MCP request')
    }

    calls.push('model')
    const authorized = account === 'anthropic' ? req.headers.get('x-api-key') === key : req.headers.get('authorization') === `Bearer ${key}`
    if (!authorized) return new Response(null, { status: 401 })
    const messages = account === 'chatgpt' ? body.input : body.messages
    const last = messages?.at(-1)
    if (!last || body.model !== model.split(':').at(-1) || body.stream !== true) throw new Error('Unexpected model request')
    const previous = messages.at(-2)
    const prompt = last.role === 'user' ? (typeof last.content === 'string' ? last.content : last.content?.[0]?.text) : undefined
    const tools = account === 'chatgpt' ? body.tools?.[0]?.tools : body.tools
    const request = { prompt, tools: (tools ?? []).map(t => {
      const { name, description } = t.function ?? t
      return { name, description }
    }) }
    if (Array.isArray(last.content)) request.document = last.content[1]?.text
    if (previous?.role === 'assistant') {
      request.previous = typeof previous.content === 'string' ? previous.content : previous.content?.[0]?.text
    }
    if (account === 'zen' && last.role === 'tool') {
      request.callId = last.tool_call_id
      request.result = last.content
      if (previous?.role === 'assistant') request.previousId = previous.tool_calls?.[0]?.id
    } else if (account === 'anthropic' && last.role === 'user' && Array.isArray(last.content)) {
      const block = last.content.find(part => part.type === 'tool_result')
      request.callId = block?.tool_use_id
      request.result = block?.content
      if (previous?.role === 'assistant' && Array.isArray(previous.content)) {
        request.previousId = previous.content.find(part => part.type === 'tool_use')?.id
      }
    } else if (account === 'chatgpt' && last.type === 'function_call_output') {
      request.callId = last.call_id
      request.result = last.output
      if (previous?.type === 'function_call' && previous.namespace === 'relay') request.previousId = previous.call_id
    }
    // The Worker imports only installStreamSplits; keep filesystem I/O in the host.
    const { project } = await import(new URL('../runtime/schedules.mjs', import.meta.url).href)
    req.signal.throwIfAborted()
    const reply = project('llm', { cursor, script, ...request })
    if (reply.error) throw new Error(`Model request ${cursor + 1}: ${reply.error}`)
    cursor = reply.next
    if (reply.hold && !reply.after) await pause(reply.hold, req.signal)
    if (reply.status !== 200) return new Response(null, { status: reply.status })
    const events = frames(provider, reply.id, reply.tool, reply.args, reply.chunks)
    if (reply.truncate) events.pop()
    const encoder = new TextEncoder()
    // Claude sends message_start and content_block_start before its deltas.
    const barrier = reply.after ? reply.after + (account === 'anthropic' ? 2 : 0) : -1
    let index = 0
    return new Response(new ReadableStream({ async pull(controller) {
      req.signal.throwIfAborted()
      if (index === barrier) await pause(reply.hold, req.signal)
      if (index === events.length) return controller.close()
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[index++])}\n\n`))
    } }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
  }
  return { model, key, env, server, calls, fetch, assertDone, replay: () => syntheticUpstream(account, script),
    held: name => gate(name).reached.promise, release: name => gate(name).resume.resolve() }
}
