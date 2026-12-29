import { build } from 'esbuild'

// Mirror Wrangler's CompiledWasm import in the Miniflare provider workers.
export async function workerModules(options) {
  const bundle = await build({
    bundle: true, write: false, format: 'esm', external: ['cloudflare:workers', '*.wasm'], ...options,
  })
  return [
    { type: 'ESModule', path: 'runtime/dist/worker.js', contents: bundle.outputFiles[0].text },
    { type: 'CompiledWasm', path: 'runtime/dist/kernel.wasm' },
    { type: 'CompiledWasm', path: 'plugins/dist/plugins.wasm' },
  ]
}
