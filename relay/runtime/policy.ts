import kernel from './dist/kernel.wasm'
import type { RequestRecord } from '../mcp/types'

export const requestStates: RequestRecord['status'][] = ['pending', 'rejected', 'invalidated', 'uncertain', 'running', 'completed', 'failed']

// Scalar facts only. WebAssembly converts booleans to i32 at the boundary.
export const policy = new WebAssembly.Instance(kernel).exports as {
  relay_page(used: number, zoom: boolean, end: number, length: number): number
  relay_recent(remaining: number, cost: number): number
  relay_span(count: number, slots: number): number
  relay_evict(size: number, ambient: number, oldest: number, turn: boolean): number
  relay_transition(status: number, event: number, current: boolean): number
  relay_receipt(retry: boolean, originalRetry: boolean, same: boolean, status: number): number
  relay_publish(status: number, current: boolean, approval: boolean, sameRequest: boolean, failed: boolean): number
  relay_approval(status: number, event: number): number
  relay_resume(status: number, deciding: boolean): number
  relay_continuation(pinned: boolean, qualified: boolean, pending: boolean, result: boolean, calls: number): number
  relay_tool_call(history: boolean, count: number, duplicate: boolean): number
}
