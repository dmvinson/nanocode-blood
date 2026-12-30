import { clientStep } from './view.mjs'
import { icon } from './chrome.mjs'

const media = (event, facts) => clientStep('media', { event, ...facts })

async function prepare(file, cancelled) {
  let bytes, plan
  if (file.type.startsWith('image/')) {
    const image = await createImageBitmap(file)
    try {
      plan = media('photo')
      const canvas = document.createElement('canvas')
      while (!cancelled() && plan.effect === 'encode') {
        const ratio = Math.min(1, plan.size / Math.max(image.width, image.height))
        canvas.width = Math.max(1, Math.round(image.width * ratio))
        canvas.height = Math.max(1, Math.round(image.height * ratio))
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
        const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', plan.quality / 100))
        plan = media('jpeg', { attempt: plan.attempt, bytes: jpeg?.size, failed: jpeg?.type !== 'image/jpeg', cancelled: cancelled() })
        if (plan.effect === 'attach') bytes = new Uint8Array(await jpeg.arrayBuffer())
      }
    } finally {
      image.close()
    }
  } else {
    bytes = new Uint8Array(await file.slice(0, media('read').limit).arrayBuffer())
    let utf8 = true
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { utf8 = false }
    plan = media('file', { name: file.name, nameUnits: file.name.length, bytes: bytes.length, utf8, nul: bytes.includes(0), cancelled: cancelled() })
  }
  if (cancelled() || plan.effect !== 'attach') return plan
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return { attachment: { name: plan.name, type: plan.mime, data: btoa(binary) } }
}

export function composerMedia(form, input, send, draft, change) {
  const bar = document.createElement('div')
  bar.className = 'media'
  const control = (label, onclick) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.onclick = onclick
    bar.append(button)
    return button
  }
  const picker = document.createElement('input')
  picker.type = 'file'
  picker.hidden = true
  picker.accept = 'image/*,text/*,.md,.json,.csv,.log'
  const attach = control('Attach', () => {
    if (!draft()?.attachment) return picker.click()
    if (media('remove').effect === 'remove') render(change(undefined))
  })
  const dictate = control('Dictate', () => voice ? advance('stop') : start())
  attach.dataset.command = 'attach'
  dictate.dataset.command = 'dictate'
  const cancel = control('Cancel', () => form.cancelMedia())
  const status = document.createElement('span')
  status.role = 'status'
  bar.append(picker, status)
  form.prepend(bar)
  let importing, voice, recognition, timer
  function render(message = '') {
    const file = draft()?.attachment
    input.required = !file
    send.disabled = !!(importing || voice)
    attach.hidden = !!(importing || voice)
    attach.ariaLabel = file ? 'Remove' : 'Attach'
    attach.replaceChildren(file ? 'Remove' : icon('plus'))
    attach.title = file ? `Remove ${file.name}` : 'Photo or UTF-8 text file up to 128 KiB'
    dictate.hidden = !!importing || !!voice && voice.phase !== 'listening'
    dictate.ariaLabel = dictate.title = voice ? 'Stop' : 'Dictate'
    dictate.replaceChildren(voice ? 'Stop' : icon('mic'))
    cancel.hidden = !send.disabled
    bar.toggleAttribute('data-active', send.disabled)
    status.textContent = message || (importing ? 'Preparing…' : voice ? voice.transcript ||
      ({ listening: 'Listening…', stopping: 'Finishing…' }[voice.phase] ?? 'Starting…') : file?.name ?? '')
  }
  form.refreshMedia = render
  form.cancelMedia = (event = 'cancel') => {
    if (importing && media('cancelImport').effect === 'clear') importing = null
    if (voice) advance(event)
    render()
  }
  picker.onchange = async () => {
    const file = picker.files[0]
    picker.value = ''
    if (!file || voice || importing || draft()?.attachment || !form.isConnected) return
    importing = file
    render()
    const cancelled = () => importing !== file || !form.isConnected
    const result = await prepare(file, cancelled).catch(() => media('importError', { cancelled: cancelled() }))
    if (cancelled()) return
    importing = null
    render(result.attachment ? change(result.attachment) : result.message)
  }

  function advance(event, facts) {
    const plan = media(event, { session: voice?.session, voice, draft: input.value, ...facts })
    voice = plan.voice.session ? plan.voice : undefined
    if (plan.effect === 'release' || plan.effect === 'insert') {
      clearTimeout(timer)
      const old = recognition
      recognition = undefined
      try { old?.abort() } catch { /* The browser already ended this session. */ }
      if (plan.effect === 'insert') {
        input.value = plan.draft
        input.dispatchEvent(new Event('input', { bubbles: true }))
        if (event !== 'leave') input.focus()
      }
    } else if (plan.effect === 'endAudio') {
      timer = setTimeout(() => advance('timeout'), plan.seconds * 1000)
      try { recognition.stop() } catch { return advance('result', { failed: true }) }
    }
    render(plan.message)
    return plan.effect
  }

  async function start() {
    const Speech = window.SpeechRecognition ?? window.webkitSpeechRecognition
    const session = crypto.getRandomValues(new Uint32Array(4)).join('-')
    // Never invoke the network-backed Web Speech default, even as a fallback.
    const available = isSecureContext && !!Speech?.available && 'processLocally' in Speech.prototype
    if (advance('start', { session, available }) !== 'speech') return
    const current = () => form.isConnected && voice?.session === session
    try {
      const lang = navigator.language
      const local = await Speech.available({ langs: [lang], processLocally: true })
      if (!current()) return
      if (local !== 'available') return advance('speech', { failed: true })
      if (advance('speech', { allowed: true }) !== 'microphone') return
      const engine = recognition = new Speech()
      engine.processLocally = true
      if (!engine.processLocally) return advance('audioError')
      engine.lang = lang
      engine.interimResults = true
      // A permission prompt can outlive the composer. Only capture starting
      // confirms both microphone permission and availability in Web Speech.
      engine.onstart = () => { if (!current()) engine.abort() }
      engine.onaudiostart = () => {
        if (!current()) return engine.abort()
        if (advance('microphone', { allowed: true, available: true }) === 'open')
          advance('audio', { available: true })
      }
      engine.onresult = ({ results }) => {
        if (current() && results.length) advance('result', { text: Array.from(results, r => r[0].transcript.trim()).join(' '),
          final: results[results.length - 1].isFinal })
      }
      engine.onerror = ({ error }) => {
        if (!current()) return
        if (voice.phase === 'microphone') {
          if (error === 'not-allowed') advance('microphone')
          else if (error === 'service-not-allowed' || error === 'language-not-supported') advance('microphone', { allowed: true })
          else advance('audioError')
        } else if (error === 'aborted' && voice.phase === 'listening') advance('interrupt')
        else advance('result', { failed: true })
      }
      engine.onend = () => {
        if (current()) advance(voice.phase === 'microphone' ? 'audioError' : 'result', { final: true })
      }
      engine.start()
    } catch {
      if (current()) advance(voice.phase === 'speech' ? 'speech' : 'audioError', { failed: true })
    }
  }
  render()
}
