// Bun equivalent of Wrangler's CompiledWasm module rule.
Bun.plugin({
  name: 'compiled-wasm',
  setup(build) {
    build.onLoad({ filter: /\.wasm$/ }, async ({ path }) => ({
      loader: 'object', exports: { default: await WebAssembly.compile(await Bun.file(path).arrayBuffer()) },
    }))
  },
})
