// Run after coverage.mjs. Only synthetic snapshots are served on loopback.
import assert from 'node:assert/strict'

const cases = await Bun.file(`${import.meta.dirname}/.blood/controls.json`).json()
const dist = `${import.meta.dirname}/dist`
// Access sign-out only exists on HTTPS. Keep the loopback key in memory.
const pem = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
  '-nodes', '-subj', '/CN=localhost', '-keyout', '-']).stdout.toString()
const tls = { key: pem.slice(0, pem.indexOf('-----BEGIN CERTIFICATE')), cert: pem.slice(pem.indexOf('-----BEGIN CERTIFICATE')) }
let state
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls, fetch(req) {
  const path = new URL(req.url).pathname
  if (path === '/api/state') return Response.json(state)
  if (path === '/api/diagnostics') return Response.json({ events: [
    { stage: 'provider', outcome: 'started', at: Date.now(), run: '00000001-0000-4000-8000-000000000001' },
  ] })
  if (path === '/api/credential') return Response.json({ connected: false, zen: false, anthropic: false })
  if (path === '/release.txt') return new Response(Bun.file(`${dist}/release.txt`))
  if (path === '/' || path === '/connect') return new Response(Bun.file(`${dist}/${path === '/' ? 'index' : 'connect'}.html`))
  return new Response(null, { status: 404 })
} })

async function browser(...args) {
  const child = Bun.spawn(['agent-browser', '--session', `parity${process.pid}`, ...args], { stderr: 'inherit' })
  const text = await new Response(child.stdout).text()
  assert.equal(await child.exited, 0, args.join(' '))
  return text.trim()
}

const controls = {
  'mcp.setup': ['form.setup [name=endpoint]', 'form.setup [name=auth]', 'form.setup button.primary'],
  'app.search': ['#find'], 'chat.search': ['#search'], 'account.manage': ['#connection'],
  'account.logout': ['#signOut'], 'notification.settings': ['#completionAlerts'],
  'chat.media': ['#composer [data-command=attach]', '#composer [data-command=dictate]'],
  diagnostics: ['#diagnostics'],
}
try {
  await browser('--ignore-https-errors', 'open', 'about:blank')
  await browser('set', 'viewport', '1280', '800', '2')
  for (const [op, input] of Object.entries(cases)) {
    state = input.state
    const route = op === 'bot.update' ? 'new' : input.page === 'chat' ? `chat/${input.thread}`
      : input.page === 'inspect' ? `inspect/${input.connection}/${input.tool}` : input.page
    await browser('open', `${server.url}?case=${op}#${route}`)
    await browser('wait', 'main:not([hidden])')
    if (op === 'bot.update') await browser('click', `[id="profile:${input.thread}"] summary`)
    if (op === 'diagnostics') await browser('click', '#preferences summary')
    for (const selector of controls[op] ?? [`[data-command="${op}"]`]) {
      const visible = await browser('eval', `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).some(el =>
        el.matches('button, a[href], select, input') && el.checkVisibility({visibilityProperty: true}) && el.getClientRects().length > 0)`)
      assert.equal(visible, 'true', `Web missing ${op}: ${selector}`)
    }
    if (op === 'diagnostics') {
      await browser('click', '#diagnostics')
      await browser('wait', '#diagnosticRun:not([hidden])')
    }
    if (op === 'account.manage') {
      await browser('click', '#connection')
      await browser('wait', '#begin')
      assert.equal(await browser('eval', `document.querySelectorAll('form.key').length`), '2')
      await browser('click', 'form.key button[type=button].primary')
      await browser('wait', 'form.key input[type=password]:not([hidden])')
    }
    if (op === 'run.cancel') {
      const actions = JSON.parse(await browser('eval', `Array.from(document.querySelectorAll('button.copyMessage'), b => b.textContent)`))
      for (const label of ['Copy', 'Quote', 'Edit as new']) assert.ok(actions.includes(label), label)
    }
  }
  console.log(`Chromium rendered ${Object.keys(cases).length} client cases`)
} finally {
  server.stop(true)
  await browser('close')
}
