import { readFile } from 'node:fs/promises'
import { projection } from '../client/web/view.mjs'

const bytes = await readFile(new URL('./dist/schedules.wasm', import.meta.url))
const { instance: { exports: w } } = await WebAssembly.instantiate(bytes)
w.__wasm_call_ctors()
const call = projection(w)

export function project(name, request) {
  return call(w[name], request)
}
