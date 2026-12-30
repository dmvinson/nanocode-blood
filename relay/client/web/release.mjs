import { clientStep } from './view.mjs'

export function watchRelease(tab, workspace, refresh, saveChat) {
  const { document, location } = tab
  const $ = selector => document.querySelector(selector)
  const release = $('meta[name="relay-release"]').content
  let checking = false
  async function checkRelease() {
    const start = clientStep('transport', { event: 'check', checking, hidden: document.hidden, signedOut: workspace().signedOut })
    if (start.effect !== 'check') return
    checking = true
    try {
      const response = await tab.fetch(start.path, {
        cache: 'no-store', redirect: 'error', signal: tab.AbortSignal.timeout(start.timeout),
      })
      const next = await response.text()
      // A stale document must not retry the same navigation.
      const key = 'relay.reload'
      const last = JSON.parse(tab.sessionStorage.getItem(key) || 'null')
      const evaluate = (refreshed, ok) => {
        const { drafts, outbox, ...facts } = workspace()
        return clientStep('transport', { event: 'release', release, next, status: response.status,
          lastTarget: last?.target, lastFrom: last?.from, refreshed, ok, ...facts, pending: !!outbox.size, hidden: document.hidden,
          editing: !!$('dialog[open], input:focus, textarea:focus, select:focus, input:checked, .media[data-active]'),
          searching: !!($('#search').value || $('#find').value), syncError: !!$('#syncError').textContent,
          notice: $('#notice').textContent, credential: !!$('form [name="credential"]'),
          drafts: Array.from(drafts, ([key, draft]) => ({ key, text: !!draft.text })) })
      }
      const plan = evaluate(false)
      if (plan.effect === 'clear') tab.sessionStorage.removeItem(key)
      if (plan.effect !== 'refresh') return
      // A missed socket event can hide an active run. Recheck local edits after the GET too.
      if (evaluate(true, await refresh()).effect !== 'save') return
      if (clientStep('transport', { event: 'saved', ok: saveChat() }).effect !== 'reload') return
      tab.sessionStorage.setItem(key, JSON.stringify({ from: release, target: next }))
      location.reload()
    } catch {
      // Offline, sign-in redirect, timeout or unavailable storage. Leave this tab untouched.
    } finally {
      checking = false
    }
  }
  tab.setInterval(checkRelease, clientStep('transport', { event: 'check', hostname: location.hostname }).ms)
  document.addEventListener('visibilitychange', checkRelease)
}
