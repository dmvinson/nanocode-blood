import type { Args } from '../mcp/types'
import { eventData } from '../sse'

function message(item: any) {
  if (item.type === 'function_call_output') return { role: 'tool', tool_call_id: item.call_id, content: item.output }
  if (item.type === 'function_call') {
    // Chat Completions needs the text, reasoning and call in one assistant message.
    return { role: 'assistant', content: item.content, reasoning_content: item.reasoning_content,
      tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }] }
  }
  if (!Array.isArray(item.content)) return item
  return { role: item.role, content: item.content.map((part: any) => part.type === 'input_image'
    ? { type: 'image_url', image_url: { url: part.image_url } }
    : { type: 'text', text: part.text }) }
}

export async function* zenStep(token: string, body: any, caller: AbortSignal) {
  const timeout = AbortSignal.timeout(120_000)
  const signal = AbortSignal.any([caller, timeout])
  let failure = 'OpenCode Zen request failed'
  try {
    signal.throwIfAborted()
    const response = await fetch('https://opencode.ai/inference/openai/v1/chat/completions', {
      method: 'POST', signal, redirect: 'manual',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        model: body.model, stream: true,
        messages: [{ role: 'system', content: body.instructions }, ...body.input.map(message)],
        ...(body.tools.length && {
          parallel_tool_calls: false,
          tools: body.tools.map(({ type, name, description, parameters }: any) => ({ type, function: { name, description, parameters } })),
        }),
      }),
    })
    if (!response.ok) {
      failure = response.status === 401 ? 'Connect OpenCode Zen to continue' : `${failure} (${response.status})`
      throw new Error(failure)
    }
    failure = 'Incomplete OpenCode Zen reply'
    if (!response.body) throw new Error(failure)
    let content = '', reasoning = '', id = '', name = '', args = ''
    let calling = false
    for await (const data of eventData(response.body, { signal })) {
      if (!data) continue
      if (data === '[DONE]') break
      const event = JSON.parse(data)
      if (event.error || !Array.isArray(event.choices)) break
      if (!event.choices.length) continue
      const [choice] = event.choices
      if (event.choices.length !== 1 || (choice.index ?? 0) !== 0) break
      const delta = choice.delta ?? {}
      for (const text of [delta.content, delta.refusal]) {
        if (text == null || text === '') continue
        if (typeof text !== 'string') throw new Error(failure)
        content += text
        yield { type: 'delta' as const, text }
        signal.throwIfAborted()
      }
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
      for (const call of delta.tool_calls ?? []) {
        if (call.index !== 0 || (call.type != null && call.type !== 'function')) throw new Error(failure)
        calling = true
        const fn = call.function
        if ([call.id, fn?.name, fn?.arguments].some(v => v != null && typeof v !== 'string')) throw new Error(failure)
        id += call.id ?? ''
        name += fn?.name ?? ''
        args += fn?.arguments ?? ''
      }
      if (choice.finish_reason == null) continue
      const output: Args[] = []
      if (calling) {
        if (choice.finish_reason !== 'tool_calls' || !id.trim() || !name.trim()) break
        // Don't let JSON parser diagnostics expose upstream argument fragments.
        JSON.parse(args)
        output.push({ type: 'function_call', call_id: id, name, arguments: args,
          content: content || null, reasoning_content: reasoning || undefined })
      } else {
        if (choice.finish_reason !== 'stop') break
        output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }] })
      }
      return { output, text: !!content }
    }
    throw new Error(failure)
  } catch {
    caller.throwIfAborted()
    if (timeout.aborted) throw new Error('OpenCode Zen request timed out')
    throw new Error(failure)
  }
}
