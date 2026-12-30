export let diagnosticHint
export let syncDecision
export let clientStep

// Project only wire fields, never transient outbox flags or other forms.
export function chatAction({ type, threadId, botId, text, runId }) {
  if (type === 'run.retry' && typeof runId === 'string') return { type, runId }
  if (type === 'message.send' && [threadId, botId, text].every((v) => typeof v === 'string'))
    return { type, threadId, botId, text }
}

export async function load(bytes) {
  const module = bytes instanceof WebAssembly.Module ? bytes : await WebAssembly.compile(bytes)
  const { exports: w } = new WebAssembly.Instance(module)
  w.__wasm_call_ctors()
  return bind(w, projection(w))
}

export function projection(w) {
  return function call(render, request) {
    const bytes = new TextEncoder().encode(JSON.stringify(request))
    const input = w.blood_alloc(bytes.length, 16)
    new Uint8Array(w.memory.buffer, input, bytes.length).set(bytes)
    let capacity = Math.max(16384, bytes.length * 2)
    try {
      for (;;) {
        const output = w.blood_alloc(capacity, 16)
        let size
        try {
          size = render(input, bytes.length, output, capacity)
          if (size <= 0) throw Error('Unexpected workspace data')
          if (size <= capacity)
            return JSON.parse(new TextDecoder().decode(new Uint8Array(w.memory.buffer, output, size)))
        } finally {
          w.blood_free(output, capacity)
        }
        capacity = size
      }
    } finally {
      w.blood_free(input, bytes.length)
    }
  }
}

export function bind(w, call) {
  diagnosticHint = (stage, outcome) => call(w.relay_diagnostic_hint, { stage, outcome, apple: false })
  syncDecision = request => call(w.relay_sync, request)
  clientStep = (domain, input) => call(w[`relay_${domain}`], input)
  return (request) => call(w.relay_view, request)
}
