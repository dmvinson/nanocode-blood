// Cloudflare Workers entrypoint with static CompiledWasm module imports.
// @ts-ignore - bundled by Cloudflare Workers CompiledWasm rule
import mainWasm from "../wasm/nanocode.wasm";
// @ts-ignore - bundled by Cloudflare Workers CompiledWasm rule
import resumeWasm from "../wasm/nanocode_resume.wasm";
import worker, { NanocodeAgentDO, registerWasmModules } from "./worker.ts";

registerWasmModules(mainWasm as WebAssembly.Module, resumeWasm as WebAssembly.Module, {
  wasmBytes: 446282,
  wasmGzipBytes: 174085,
  resumeWasmBytes: 109747,
  resumeWasmGzipBytes: 45367,
});

export { NanocodeAgentDO };
export default worker;
