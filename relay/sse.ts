const maxEventBytes = 2 * 1024 * 1024

// Dispatch only blank-line-terminated events. A CR ends a line immediately;
// consume its optional LF even if it arrives in the next chunk.
export async function* eventData(body: ReadableStream<Uint8Array>,
  { signal, maxBytes = Infinity }: { signal?: AbortSignal; maxBytes?: number } = {}) {
  const reader = body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let line = '', data = '', bytes = 0, afterCR = false
  try {
    while (true) {
      signal?.throwIfAborted()
      const { value: chunk, done } = await reader.read()
      signal?.throwIfAborted()
      if (done) return
      maxBytes -= chunk.byteLength
      if (maxBytes < 0) throw new Error('Event stream too large')
      let start = 0
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i]
        if (afterCR) {
          afterCR = false
          if (byte === 10) { start = i + 1; continue }
        }
        if (++bytes > maxEventBytes) throw new Error('Event too large')
        if (byte !== 13 && byte !== 10) continue
        afterCR = byte === 13
        // Decode the terminator too so an incomplete UTF-8 sequence cannot span lines.
        line += decoder.decode(chunk.subarray(start, i + 1), { stream: true }).slice(0, -1)
        start = i + 1
        if (!line) {
          bytes = 0
          if (data) {
            yield data.slice(0, -1)
            signal?.throwIfAborted()
            data = ''
          }
        } else if (line === 'data' || line.startsWith('data:')) {
          data += line.slice(line[5] === ' ' ? 6 : 5) + '\n'
        }
        line = ''
      }
      if (start < chunk.length) line += decoder.decode(chunk.subarray(start), { stream: true })
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}
