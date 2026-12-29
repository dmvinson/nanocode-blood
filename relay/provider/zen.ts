import type { Args } from '../mcp/types'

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

export const zen = {
  label: 'OpenCode Zen', url: 'https://opencode.ai/inference/openai/v1/chat/completions',
  body({ model, instructions, input, tools }: any) {
    return {
      model, stream: true, messages: [{ role: 'system', content: instructions }, ...input.map(message)],
      ...(tools.length && {
        parallel_tool_calls: false,
        tools: tools.map(({ type, name, description, parameters }: any) => ({ type, function: { name, description, parameters } })),
      }),
    }
  },
  async *reply(events: AsyncIterable<any>, signal: AbortSignal) {
    let content = '', reasoning = '', id = '', name = '', args = ''
    let calling = false
    for await (const event of events) {
      if (event.error || !Array.isArray(event.choices)) break
      if (!event.choices.length) continue
      const [choice] = event.choices
      if (event.choices.length !== 1 || (choice.index ?? 0) !== 0) break
      const delta = choice.delta ?? {}
      for (const text of [delta.content, delta.refusal]) {
        if (text == null || text === '') continue
        if (typeof text !== 'string') return
        content += text
        yield { type: 'delta' as const, text }
        signal.throwIfAborted()
      }
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
      for (const call of delta.tool_calls ?? []) {
        if (call.index !== 0 || (call.type != null && call.type !== 'function')) return
        calling = true
        const fn = call.function
        if ([call.id, fn?.name, fn?.arguments].some(v => v != null && typeof v !== 'string')) return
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
  },
}
