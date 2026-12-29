const decoder = new TextDecoder('utf-8', { fatal: true })
const encoder = new TextEncoder()

// Scalar exports can share an instance. A buffer operation owns its scratch
// heap for one synchronous call, including any allocations made by std.json.
export function exchange(module: WebAssembly.Module, entry: string, input: Uint8Array, capacity: number) {
  const wasm = new WebAssembly.Instance(module).exports as {
    memory: WebAssembly.Memory
    blood_alloc(size: number, align: number): number
  } & Record<string, (ptr: number, size: number, out: number, capacity: number) => number>
  const ptr = wasm.blood_alloc(input.length, 16)
  const out = wasm.blood_alloc(capacity, 16)
  new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input)
  const length = wasm[entry](ptr, input.length, out, capacity)
  if (length < 0 || length > capacity) throw new Error(`Invalid ${entry} output`)
  return decoder.decode(new Uint8Array(wasm.memory.buffer, out, length))
}

export function dispatchJson(module: WebAssembly.Module, entry: string, value: unknown, extra = 2048) {
  const bytes = encoder.encode(JSON.stringify(value))
  const output = exchange(module, entry, bytes, bytes.length * 2 + extra)
  if (!output) throw new Error('Invalid plugin input or output')
  return JSON.parse(output)
}
