// Agent panel extras e2e — starter prompt cards, in-panel Model / Reasoning-effort
// pickers, the scroll-to-latest button, and the credits CTA (`missingKeyState`)
// over CDP against the running dev app.
//
// Flow: save settings + session list → point both providers at a local fake
// OpenAI-compatible SSE server (a *local* baseUrl makes `canStream` true with no
// key, exactly like the Ollama path) → open the panel on a fresh probe session:
//   A) the empty state shows "Ask anything, or start with:" + the 7 starter
//      cards; clicking one only fills the composer (the original's
//      `populatePrompt`), and no key state is in sight;
//   B) the pickers: model catalog + provider-follows-model + effort ladder + the
//      BYOK lamp (conditional on a stored key);
//   C) a send against the fake server streams a long answer → cards disappear,
//      the list overflows, and the scroll-to-latest button appears only when
//      > 80 px from the bottom, jumping back on click;
//   D) with a non-local baseUrl and no OpenAI key, `missingKeyState` renders as
//      the footer band (messages present) and as the empty state (new chat):
//      credits capsule → honest sign-in note → "First-time sign-ups only" → the
//      add-a-key link that opens Settings;
//   E) flip back to the local baseUrl → the starter cards return (the
//      `canStream` gate is live).
// Finally: probe sessions deleted, settings restored, original session selected.
import fs from 'node:fs'
import http from 'node:http'
import cp from 'node:child_process'

// --- CDP bootstrap (same shape as mismatch-e2e.mjs) --------------------------
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
const ws = new WebSocket(t.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
let id = 0
const pend = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id)
    pend.delete(m.id)
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)
  }
})
const call = (method, params = {}) =>
  new Promise((res, rej) => {
    const n = ++id
    pend.set(n, { resolve: res, reject: rej })
    ws.send(JSON.stringify({ id: n, method, params }))
  })
const ev = async (e) => {
  const r = await call('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failures = 0
const ok = (msg) => console.log('  ok  ' + msg)
const bad = (msg) => {
  failures++
  console.log('FAIL  ' + msg)
}
const assert = (cond, msg) => (cond ? ok(msg) : bad(msg))
const skip = (msg) => console.log('SKIP  ' + msg)

// --- fake OpenAI-compatible SSE server (long answer ⇒ a scrollable list) -----
const LONG =
  'The agent answered with a long readout so the message list overflows its viewport and has to scroll. '.repeat(28)
let hits = 0
const server = http.createServer((req, res) => {
  if (!req.url || !req.url.includes('/chat/completions')) {
    res.writeHead(404).end()
    return
  }
  const parts = []
  req.on('data', (c) => parts.push(c))
  req.on('end', () => {
    hits++
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: LONG.slice(0, 1100) }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: LONG.slice(1100, 2200) }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: LONG.slice(2200) }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
    ]
    for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n')
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
const fakeUrl = await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address()
    resolve(`http://127.0.0.1:${addr.port}/v1`)
  })
})
console.log('fake provider at ' + fakeUrl)

// --- helpers -----------------------------------------------------------------
const getSettings = async () => JSON.parse(await ev(`window.palmier.settingsGet().then(function(r){ return JSON.stringify(r) })`))
const setSettings = async (patch) =>
  ev(`window.palmier.settingsSet(${JSON.stringify(patch)}).then(function(){ return 'ok' }, function(e){ return 'err:' + e.message })`)
const agentState = async () => JSON.parse(await ev(`window.palmier.agentGetState().then(function(r){ return JSON.stringify(r) })`))
const has = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`)
const count = (sel) => ev(`document.querySelectorAll(${JSON.stringify(sel)}).length`)
const text = (sel) => ev(`(function(){ var e = document.querySelector(${JSON.stringify(sel)}); return e ? e.textContent.trim() : null })()`)
const click = (sel) =>
  ev(`(function(){ var e = document.querySelector(${JSON.stringify(sel)}); if (!e) return 'no-el'; e.click(); return 'clicked' })()`)
const reopenPanel = async () => {
  await ev(`window.__palmierStore.getState().setAgentOpen(false)`)
  await sleep(200)
  await ev(`window.__palmierStore.getState().setAgentOpen(true)`)
  await sleep(400)
}
const pickOption = async (sel, value) =>
  ev(
    `(function(){ var s = document.querySelector(${JSON.stringify(sel)}); if (!s) return 'no-select';` +
      `s.value = ${JSON.stringify(value)};` +
      `s.dispatchEvent(new Event('input', { bubbles: true }));` +
      `s.dispatchEvent(new Event('change', { bubbles: true })); return 'picked' })()`
  )
const waitFor = async (fn, ms = 6000, step = 200) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(step)
  }
  return null
}
// Chromium pauses rAF/compositor for occluded windows — a `behavior:'smooth'`
// scroll then never advances and React's scheduler renders late. Raise the real
// window (the established prelude) before anything frame-driven.
const raiseWindows = () => {
  const ps = [
    "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h);' -Name W -Namespace U | Out-Null;",
    'Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'
  ].join(' ')
  try {
    cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 15000 })
  } catch (e) {
    console.log('window raise skipped: ' + e.message)
  }
}
const shot = async (file) => {
  try { await call('Page.bringToFront') } catch { /* older builds */ }
  raiseWindows()
  await sleep(600)
  await call('Page.setWebLifecycleState', { state: 'active' })
  await call('Page.captureScreenshot', { format: 'png' }) // warm-up frame (occlusion staleness)
  await sleep(500)
  const s = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(file, Buffer.from(s.data, 'base64'))
  ok('screenshot ' + file)
}

const STARTER_TITLES = [
  'Keep the best takes',
  'Sync my multicam',
  'Generate B-roll',
  'Score my timeline',
  'Cut to the beat',
  'Add captions',
  'Make vertical shorts'
]

let saved = null
let savedAgent = null
let panelWasOpen = false
const probeSessions = []

try {
  // --- setup: save state, point both providers at the local fake --------------
  saved = await getSettings()
  savedAgent = await agentState()
  const en = String(saved.activeLanguage || '').startsWith('en')
  const ctaOk = saved.openai.keyHint === ''
  console.log('language:', saved.activeLanguage, '| english asserts:', en, '| openai key stored:', saved.openai.keyHint !== '', '| cta phase:', ctaOk)
  console.log('saved: provider=' + saved.provider + ' model=' + saved.model + ' effort=' + saved.reasoningEffort)

  const st = JSON.parse(await ev(`JSON.stringify({ open: window.__palmierStore.getState().agentOpen })`))
  panelWasOpen = !!st.open

  assert((await setSettings({ provider: 'openai' })) === 'ok', 'provider switched to openai (probe)')
  assert((await setSettings({ baseUrl: fakeUrl, baseUrlProvider: 'anthropic' })) === 'ok', 'anthropic baseUrl → local fake (probe)')
  assert((await setSettings({ baseUrl: fakeUrl, baseUrlProvider: 'openai' })) === 'ok', 'openai baseUrl → local fake (probe)')

  await ev(`window.__palmierStore.getState().setAgentOpen(true)`)
  await sleep(500)
  assert((await has('.agent-panel')) === true, 'the agent panel opens')

  // A fresh probe session keeps the user's conversations untouched.
  await ev(`window.palmier.agentNewSession().then(function(){ return 'x' })`)
  await sleep(400)
  const afterNew = await agentState()
  probeSessions.push(afterNew.currentId)

  // --- A: starter prompt cards ------------------------------------------------
  assert((await has('.agent-emptywrap')) === true, 'the empty branch renders (fresh session, not streaming)')
  assert((await has('.agent-starters')) === true, 'the starter block renders when canStream is true')
  const title = await text('.agent-starters-title')
  if (en) assert(title === 'Ask anything, or start with:', "the original's title line: " + JSON.stringify(title))
  else assert(!!title, 'the title line renders (non-English locale)')
  assert((await count('.agent-starter')) === 7, 'all 7 starter cards are present')
  if (en) {
    const titles = await ev(
      `[].map.call(document.querySelectorAll('.agent-starter-title'), function(e){ return e.textContent.trim() }).join('|')`
    )
    assert(titles === STARTER_TITLES.join('|'), "the original's card titles in order: " + titles)
  }
  assert((await has('.agent-nokey')) === false, 'no key state while canStream is true')
  assert((await has('.agent-config')) === false, 'the old config row is gone (the pickers carry it now)')
  assert((await has('.agent-banner')) === false, 'the old "No API key" banner is gone (missingKeyState replaces it)')

  assert((await click('.agent-starter')) === 'clicked', 'the first starter card answers the click')
  await sleep(250)
  const draftAfter = await ev(`window.__palmierStore.getState().draft`)
  assert(String(draftAfter).indexOf('Tighten this edit') === 0, 'the card only fills the composer (populatePrompt)')
  assert((await ev(`document.querySelector('.agent-messages .agent-msg') === null`)) === true, 'nothing was sent')
  await ev(`window.__palmierStore.getState().setDraft('')`)
  await sleep(150)

  await shot('tmp/ui-82-agent-starters.png')

  // --- B: in-panel pickers ----------------------------------------------------
  assert((await has('.agent-input-row .agent-model')) === true, 'the Model picker sits in the input box')
  assert((await has('.agent-input-row .agent-effort')) === true, 'the Reasoning-effort picker sits in the input box')
  const modelOpts = await count('.agent-model option')
  assert(modelOpts >= 9, 'the model catalog lists every known model (' + modelOpts + ')')
  const effortVals = await ev(
    `[].map.call(document.querySelectorAll('.agent-effort option'), function(o){ return o.value }).join(',')`
  )
  assert(effortVals === 'minimal,low,medium,high', 'the effort ladder options: ' + effortVals)
  const lamp = await has('.agent-byok')
  if (saved.openai.keyHint !== '') assert(lamp === true, 'the BYOK lamp shows for a stored key')
  else assert(lamp === false, 'no BYOK lamp without a stored key')

  // effort pick → the stored settings follow (same field Settings ▸ Agent edits)
  assert((await pickOption('.agent-effort', 'high')) === 'picked', 'the effort picker takes a new value')
  const eff = await waitFor(async () => (await getSettings()).reasoningEffort === 'high')
  assert(!!eff, 'reasoningEffort persisted as high')

  // model pick across providers → provider follows the model, then back
  assert((await pickOption('.agent-model', 'claude-sonnet-4-5')) === 'picked', 'the model picker takes an anthropic model')
  const cross = await waitFor(async () => {
    const s = await getSettings()
    return s.model === 'claude-sonnet-4-5' && s.provider === 'anthropic'
  })
  assert(!!cross, 'model + provider switched together (the original\'s model → provider map)')
  assert((await pickOption('.agent-model', 'gpt-4o')) === 'picked', 'the model picker switches back to openai')
  const back = await waitFor(async () => {
    const s = await getSettings()
    return s.model === 'gpt-4o' && s.provider === 'openai'
  })
  assert(!!back, 'provider followed the model back to openai')
  const shown = await ev(`document.querySelector('.agent-model').value`)
  assert(shown === 'gpt-4o', 'the select shows the active model (' + shown + ')')

  // --- C: send against the fake server → cards gone, scroll-to-latest ---------
  await ev(`window.__palmierStore.getState().setDraft('ping the agent')`)
  await sleep(200)
  assert((await click('.agent-input-row .btn.primary')) === 'clicked', 'Send answers with the draft set')
  const gotText = await waitFor(async () => {
    const len = await ev(
      `(function(){ var e = document.querySelector('.agent-msg.assistant .agent-text'); return e ? e.textContent.length : 0 })()`
    )
    return len > 2000
  }, 15000)
  assert(!!gotText, 'the long answer streamed into an assistant message')
  assert(hits >= 1, 'the fake provider was actually called (' + hits + ' request(s))')
  assert((await has('.agent-starters')) === false, 'the starter cards leave once messages exist')
  await sleep(400)
  assert((await has('.agent-latest')) === false, 'no scroll-to-latest button while at the bottom')
  raiseWindows()
  await sleep(600)
  await ev(`document.querySelector('.agent-messages').scrollTop = 0`)
  const appeared = await waitFor(async () => (await has('.agent-latest')) === true, 6000)
  assert(appeared === true, 'the button appears once > 80 px from the bottom')
  assert((await ev(`document.querySelector('.agent-messages').scrollTop`)) < 50, 'the list really sits at the top')
  assert((await click('.agent-latest')) === 'clicked', 'the scroll-to-latest button answers')
  const jumped = await waitFor(
    async () =>
      ev(`(function(){ var e = document.querySelector('.agent-messages'); return e.scrollHeight - e.scrollTop - e.clientHeight < 10 })()`),
    8000
  )
  assert(jumped === true, 'the list jumped back to the end')
  const hid = await waitFor(async () => (await has('.agent-latest')) === false, 4000)
  assert(hid === true, 'the button hides again at the bottom')

  // --- D: credits CTA (footer band, then empty state) -------------------------
  if (ctaOk) {
    assert((await setSettings({ baseUrl: 'https://api.openai.com/v1', baseUrlProvider: 'openai' })) === 'ok', 'openai baseUrl → non-local (no key ⇒ !canStream)')
    await reopenPanel()
    assert((await has('.agent-panel > .agent-nokey')) === true, "missingKeyState shows above the input while messages exist (footer gate)")
    assert((await has('.agent-panel > .agent-nokey .agent-cta')) === true, 'the credits capsule is there')
    if (en) {
      const ctaText = await text('.agent-panel > .agent-nokey .agent-cta')
      assert(ctaText.indexOf('Log in for 250 free credits') >= 0, "the original's credits label: " + JSON.stringify(ctaText))
      const note = await text('.agent-panel > .agent-nokey .agent-nokey-note')
      assert(note === 'First-time sign-ups only', "the original's sign-ups line: " + JSON.stringify(note))
    }
    assert((await click('.agent-panel > .agent-nokey .agent-cta')) === 'clicked', 'the capsule answers the click')
    await sleep(250)
    const errText = await text('.agent-cta-error')
    assert(String(errText).indexOf("Sign-in isn") === 0, 'the honest sign-in reason surfaces (no backend to reach)')
    assert((await click('.agent-panel > .agent-nokey .agent-nokey-link')) === 'clicked', 'the add-a-key link answers')
    await sleep(500)
    assert((await has('.modal-backdrop .settings-dialog')) === true, 'the link opens Settings')
    if (en) {
      // the tab's textContent is icon + label ("✦Agent") — read the label span only
      const selTab = await ev(
        `(function(){ var e = document.querySelector('.settings-tab.sel'); if (!e) return null;` +
          `var spans = [].filter.call(e.querySelectorAll('span'), function(s){ return !s.classList.contains('ic') });` +
          `return spans.length ? spans[spans.length - 1].textContent.trim() : null })()`
      )
      assert(selTab === 'Agent', "and lands on the Agent pane (" + selTab + ')')
    }
    await ev(`window.__palmierStore.getState().setSettingsOpen(false)`)
    await sleep(300)
    assert((await has('.modal-backdrop')) === false, 'Settings closes again')

    await shot('tmp/ui-83-agent-nokey.png')

    // empty-state variant on a new chat
    await ev(`window.palmier.agentNewSession().then(function(){ return 'x' })`)
    await sleep(500)
    const st2 = await agentState()
    probeSessions.push(st2.currentId)
    assert((await has('.agent-emptywrap .agent-nokey')) === true, 'the empty state shows missingKeyState when !canStream')

    // --- E: flip back → the cards return --------------------------------------
    assert((await setSettings({ baseUrl: fakeUrl, baseUrlProvider: 'openai' })) === 'ok', 'openai baseUrl → local again')
    await reopenPanel()
    assert((await has('.agent-starters')) === true, 'the starter cards return once canStream is true again')
    assert((await has('.agent-nokey')) === false, 'and the key state is gone')
  } else {
    skip('credits CTA phases (an OpenAI key is stored on this machine — never touched)')
  }
} finally {
  // --- restore: sessions, settings, panel -------------------------------------
  const now = await agentState()
  const keep = new Set(savedAgent.sessions.map((s) => s.id))
  for (const s of now.sessions) {
    if (!keep.has(s.id)) {
      await ev(`window.palmier.agentDeleteSession(${JSON.stringify(s.id)}).then(function(){ return 'x' })`)
      await sleep(250)
    }
  }
  await ev(`window.palmier.agentSelectSession(${JSON.stringify(savedAgent.currentId)}).then(function(){ return 'x' })`)
  await sleep(300)
  const end = await agentState()
  assert(end.sessions.length === savedAgent.sessions.length, 'the probe sessions are deleted (' + end.sessions.length + ' left)')
  assert(end.currentId === savedAgent.currentId, 'the original session is selected again')

  await setSettings({ provider: saved.provider, model: saved.model, reasoningEffort: saved.reasoningEffort })
  await setSettings({ baseUrl: saved.anthropic.baseUrl, baseUrlProvider: 'anthropic' })
  await setSettings({ baseUrl: saved.openai.baseUrl, baseUrlProvider: 'openai' })
  const back = await getSettings()
  assert(
    back.provider === saved.provider &&
      back.model === saved.model &&
      back.reasoningEffort === saved.reasoningEffort &&
      back.anthropic.baseUrl === saved.anthropic.baseUrl &&
      back.openai.baseUrl === saved.openai.baseUrl,
    'settings restored exactly (provider/model/effort/baseUrls)'
  )

  await ev(`window.__palmierStore.getState().setAgentOpen(${panelWasOpen ? 'true' : 'false'})`)
  server.close()
}

console.log(failures === 0 ? '\nALL AGENT-EXTRAS CHECKS PASSED' : `\n${failures} FAILURE(S)`)
ws.close()
process.exit(failures === 0 ? 0 : 1)
