// Only simulation hosts import this clock. A stalled external call can cross
// a deadline only when the schedule advances, regardless of machine speed.
export function clock(start) {
  let now = start
  const deadlines = new Map()
  return {
    now: () => now,
    timeout(ms) {
      const controller = new AbortController()
      deadlines.set(controller, now + ms)
      return controller.signal
    },
    advance(ms) {
      now += ms
      for (const [controller, at] of deadlines) if (now >= at) {
        deadlines.delete(controller)
        controller.abort(new DOMException('Deadline', 'TimeoutError'))
      }
    },
  }
}
