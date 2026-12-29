import { unstable_dev } from 'wrangler'

export const token = crypto.randomUUID()
export const start = persistTo => unstable_dev('runtime/index.ts', {
  local: true, port: 0, persist: Boolean(persistTo), persistTo, logLevel: 'error', envFiles: [],
  vars: { LOCAL_TOKEN: token, RELAY_FIXTURES: '1' },
  experimental: { disableExperimentalWarning: true, watch: false, forceLocal: true },
})
