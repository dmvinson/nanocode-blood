import type { Args } from '../mcp/types'
import { eventData } from '../sse'

function messages(input: any[]) {
  const result: { role: string; content: Args[] }[] = []
  for (const item of input) {
    if (item.type === 'function_call') {
      // Text and tool use from one assistant turn must precede the user tool result.
      if (result.at(-1)?.role !== 'assistant') result.push({ role: 'assistant', content: [] })
      result.at(-1)!.content.push({ type: 'tool_use', id: item.call_id, name: item.name, input: JSON.parse(item.arguments) })
    } else if (item.type === 'function_call_output') {
      result.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: item.call_id, content: item.output }] })
    } else if (typeof item.content === 'string') {
      if (item.content) result.push({ role: item.role, content: [{ type: 'text', text: item.content }] })
    } else {
      const content = item.content.map((part: any) => {
        if (part.type === 'input_text' || part.type === 'output_text') return { type: 'text', text: part.text }
        const image = part.type === 'input_image' && /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(part.image_url)
        if (!image) throw new Error('Unsupported attachment')
        return { type: 'image', source: { type: 'base64', media_type: image[1], data: image[2] } }
      })
      result.push({ role: item.role, content })
    }
  }
  return result
}

export async function* anthropicStep(token: string, body: any, caller: AbortSignal) {
  const timeout = AbortSignal.timeout(120_000)
  const signal = AbortSignal.any([caller, timeout])
  let failure = 'Claude request failed'
  try {
    signal.throwIfAborted()
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal, redirect: 'manual',
      headers: { 'x-api-key': token, 'anthropic-version': '2023-06-01',
        'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        model: body.model, stream: true, max_tokens: 8192, system: body.instructions, messages: messages(body.input),
        ...(body.tools.length && {
          tools: body.tools.map(({ name, description, parameters }: any) => ({ name, description, input_schema: parameters })),
          tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        }),
      }),
    })
    if (!response.ok) {
      failure = response.status === 401 ? 'Connect Claude to continue' : `Claude request failed (${response.status})`
      throw new Error(failure)
    }
    failure = 'Incomplete Claude reply'
    if (!response.body) throw new Error(failure)
    const output: Args[] = []
    let text = false, tool = false, index = 0, reason = '', partial = ''
    let block: Args | undefined
    for await (const data of eventData(response.body, { signal })) {
      signal.throwIfAborted()
      if (!data) continue
      const event = JSON.parse(data)
      if (event.type === 'error') break
      if (event.type === 'content_block_start') {
        if (reason || block || event.index !== index) break
        block = event.content_block
        if (!block) break
        partial = ''
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          partial = block.text
          text = true
          yield { type: 'delta' as const, text: partial }
        }
      } else if (event.type === 'content_block_delta') {
        if (!block || event.index !== index) break
        const delta = event.delta
        if (block.type === 'text') {
          if (delta.type !== 'text_delta' || typeof delta.text !== 'string') break
          if (!delta.text) continue
          partial += delta.text
          text = true
          yield { type: 'delta' as const, text: delta.text as string }
        } else if (block.type === 'tool_use') {
          if (delta.type !== 'input_json_delta' || typeof delta.partial_json !== 'string') break
          partial += delta.partial_json
        }
      } else if (event.type === 'content_block_stop') {
        if (!block || event.index !== index) break
        if (block.type === 'text' && partial.trim()) {
          output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: partial }] })
        } else if (block.type === 'tool_use') {
          const args = partial ? JSON.parse(partial) : block.input
          if (!args || typeof args !== 'object' || Array.isArray(args)) break
          output.push({ type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(args) })
          tool = true
        }
        block = undefined
        index++
      } else if (event.type === 'message_delta') {
        if (block) break
        reason = event.delta.stop_reason ?? reason
      } else if (event.type === 'message_stop') {
        if (block || (tool ? reason !== 'tool_use' : reason !== 'end_turn' && reason !== 'stop_sequence')) break
        return { output, text }
      }
    }
  } catch {
    // Network errors and JSON parser diagnostics can include private request or response data.
    caller.throwIfAborted()
    if (timeout.aborted) throw new Error('Claude request timed out')
  }
  throw new Error(failure)
}
