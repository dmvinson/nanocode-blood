// Node test equivalent of Wrangler's CompiledWasm module rule.
import { registerHooks } from 'node:module'
registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.wasm')) return next(url, context)
    return { shortCircuit: true, format: 'module', source: `
      import { readFileSync } from 'node:fs'
      export default new WebAssembly.Module(readFileSync(new URL(import.meta.url)))` }
  },
})
