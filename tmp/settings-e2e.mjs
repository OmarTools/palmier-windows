// Settings window e2e — sidebar + all seven panes of the ported SettingsView:
// Account honesty (toast), General (language locked, real notifications toggle flip,
// privacy disabled), Appearance (theme cards disabled, layout card actually moves the
// workspace, timeline color change lands on CSS var + settings + a drawn clip, Reset All),
// Models honesty, Agent (form + MCP Integrations toggle off/on with restore), Skills
// honesty, Storage (real size, Clear cache empties the folders). Restores every setting
// it touched (colors, layout, notifications) and leaves MCP running.
import fs from 'node:fs'
import path from 'node:path'

const CACHE_DIR = 'C:\\Users\\aottw\\Documents\\Palmier Pro\\transcripts'
const PROBE_FILE = path.join(CACHE_DIR, '__settings-probe.tmp')

// A known cache file so Clear cache has something to eat (and its absence to prove).
fs.mkdirSync(CACHE_DIR, { recursive: true })
fs.writeFileSync(PROBE_FILE, Buffer.alloc(2048, 1))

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

if (process.argv.includes('--reload')) {
  await call('Page.reload', {})
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    if ((await ev('!!window.__palmierStore')) === true) break
  }
  await sleep(800)
}

// --- snapshot + open a document with a video clip ---------------------------------------
const snap = JSON.parse(await ev(`window.palmier.settingsGet().then(function(v){ return JSON.stringify({ colors: v.timelineClipColors, layout: v.layoutPreset, notif: v.notificationsEnabled, mcp: v.mcpEnabled, provider: v.provider }) })`))
console.log('snapshot:', JSON.stringify(snap))

const opened = await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(function(r){ return JSON.stringify(r) }).catch(function(e){ return 'THREW ' + String(e) })`)
console.log('open:', opened)
await sleep(1500)

// --- open the dialog --------------------------------------------------------------------
await ev(`window.__palmierStore.getState().setSettingsOpen(true)`)
await sleep(500)
assert((await ev(`!!document.querySelector('.settings-dialog')`)) === true, 'settings dialog opens')

const tabText = () => ev(`JSON.stringify([].map.call(document.querySelectorAll('.settings-side .settings-tab'), function(b){ return { label: b.children[1].textContent, sel: b.classList.contains('sel') } }))`)
const clickTab = async (label) => {
  await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.settings-side .settings-tab'), function(x){ return x.children[1].textContent === ${JSON.stringify(label)} }); if (!b) return 'no-tab'; b.click(); return 'clicked' })()`)
  await sleep(300)
}
const paneText = () => ev(`(function(){ var p = document.querySelector('.settings-pane'); return p ? p.textContent : null })()`)
const h3 = () => ev(`(function(){ var h = document.querySelector('.settings-pane h3'); return h ? h.textContent : null })()`)

// --- sidebar ----------------------------------------------------------------------------
const tabs = JSON.parse(await tabText())
assert(JSON.stringify(tabs.map((x) => x.label)) === JSON.stringify(['Account', 'General', 'Appearance', 'Models', 'Agent', 'Skills', 'Storage']), 'sidebar lists all seven panes in order')
assert(tabs.find((x) => x.sel)?.label === 'General', 'opens on General (the original\'s no-backend fallback)')

// --- Account ----------------------------------------------------------------------------
await clickTab('Account')
assert((await h3()) === 'Account', 'Account pane title')
const accText = await paneText()
assert(!!accText && accText.includes('Sign in to subscribe and use AI generation.'), 'Account shows the original signed-out copy')
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.settings-pane .btn'), function(x){ return x.textContent.trim() === 'Sign in with Google' }); if (!b) return 'no-btn'; b.click(); return 'clicked' })()`)
await sleep(400)
const toast = await ev(`(function(){ var el = document.querySelector('.toast span'); return el ? el.textContent : null })()`)
assert(!!toast && toast.includes('Account services are not available in this build'), 'inert sign-in says why (toast: ' + JSON.stringify(toast) + ')')
const honestAcc = await ev(`(function(){ var el = document.querySelector('.settings-pane .set-honest'); return el ? el.textContent : null })()`)
assert(!!honestAcc && honestAcc.includes('account service'), 'Account honest box explains the missing backend')

// --- General ----------------------------------------------------------------------------
await clickTab('General')
assert((await h3()) === 'General', 'General pane title')
const gen = JSON.parse(await ev(`JSON.stringify((function(){
  var sel = document.querySelector('.settings-pane select')
  var sw = [].map.call(document.querySelectorAll('.settings-pane button.set-switch'), function(b){ return { label: b.getAttribute('aria-label') || (b.parentNode.textContent || '').slice(0, 40), disabled: b.disabled, on: b.classList.contains('on') } })
  var titles = [].map.call(document.querySelectorAll('.settings-pane .set-stitle'), function(e){ return e.textContent })
  return { sel: sel ? { value: sel.value, disabled: sel.disabled, opts: sel.options.length } : null,
           switches: sw, titles: titles,
           footer: !!document.querySelector('.settings-dialog .modal-footer'),
           notes: [].map.call(document.querySelectorAll('.settings-pane .set-note'), function(e){ return e.textContent }).join(' | ') }
})())`))
console.log('general:', JSON.stringify(gen))
assert(gen.sel && !gen.sel.disabled && gen.sel.opts === 29 && gen.sel.value === 'system', 'language select live: System + the 28 shipped languages (the original\'s picker)')
assert(JSON.stringify(gen.titles) === JSON.stringify(['General', 'Notifications', 'Privacy & Diagnostics']), 'General sections: General / Notifications / Privacy & Diagnostics')
assert(gen.switches.length === 3 && !gen.switches[0].disabled && gen.switches[1].disabled && gen.switches[2].disabled, 'notifications toggle live; both privacy toggles disabled')
assert(!gen.footer, 'Save/Cancel footer only exists on the Agent pane')
assert(gen.notes.includes('sends neither'), 'privacy honesty note present')

// notifications: real flip, then flip back
const notifSel = `[aria-label="Show notifications"]`
const notif0 = (await ev(`window.palmier.settingsGet().then(function(v){ return v.notificationsEnabled })`))
await ev(`(function(){ document.querySelector('${notifSel}').click(); return 'x' })()`)
await sleep(500)
const notif1 = await ev(`window.palmier.settingsGet().then(function(v){ return v.notificationsEnabled })`)
assert(notif1 === !notif0, 'notifications toggle flips the persisted setting (' + notif0 + ' -> ' + notif1 + ')')
await ev(`(function(){ document.querySelector('${notifSel}').click(); return 'x' })()`)
await sleep(500)
const notif2 = await ev(`window.palmier.settingsGet().then(function(v){ return v.notificationsEnabled })`)
assert(notif2 === notif0, 'second click restores it (' + notif2 + ')')

// --- Appearance -------------------------------------------------------------------------
await clickTab('Appearance')
assert((await h3()) === 'Appearance', 'Appearance pane title')
const app = JSON.parse(await ev(`JSON.stringify((function(){
  var groups = [].slice.call(document.querySelectorAll('.settings-pane .set-cards'))
  var themes = groups[0] ? [].map.call(groups[0].children, function(b){ return { label: b.querySelector('.set-card-lbl').textContent, disabled: b.disabled, sel: b.classList.contains('sel') } }) : []
  var layouts = groups[1] ? [].map.call(groups[1].children, function(b){ return { label: b.querySelector('.set-card-lbl').textContent, disabled: b.disabled, sel: b.classList.contains('sel') } }) : []
  var rows = [].map.call(document.querySelectorAll('.set-color-row'), function(r){ return { nm: r.querySelector('.nm').textContent, hex: r.querySelector('.hex').textContent } })
  var reset = document.querySelector('.set-foot .btn')
  return { themes: themes, layouts: layouts, rows: rows,
           reset: reset ? { disabled: reset.disabled } : null,
           previews: document.querySelectorAll('.set-preview .ap-scene, .set-preview .lp').length }
})())`))
console.log('appearance:', JSON.stringify(app))
assert(app.themes.length === 3 && app.themes.every((x) => x.disabled) && app.themes.find((x) => x.sel)?.label === 'Dark', 'three theme cards, all disabled, Dark marked as what ships')
assert(app.previews >= 6, 'every card renders its preview scene (' + app.previews + ')')
assert(app.layouts.length === 3 && !app.layouts.some((x) => x.disabled), 'three layout cards, all live')
assert(app.layouts.find((x) => x.sel)?.label.startsWith(snap.layout[0].toUpperCase() + snap.layout.slice(1)), 'selected layout card matches the persisted preset')
assert(JSON.stringify(app.rows.map((r) => r.nm)) === JSON.stringify(['Video', 'Audio', 'Image', 'Text', 'Sequence']), 'five timeline color rows (no Animation — no Lottie clips here)')

// layout card actually moves the workspace + persists (second .set-cards group = layouts)
await ev(`(function(){ var g = document.querySelectorAll('.settings-pane .set-cards')[1]; if (!g) return 'no-group'; var b = g.children; for (var i = 0; i < b.length; i++) if (b[i].textContent.indexOf('Media') === 0) b[i].click(); return 'x' })()`)
await sleep(600)
const afterMedia = JSON.parse(await ev(`JSON.stringify({ store: window.__palmierStore.getState().layoutPreset, settings: null })`))
afterMedia.settings = await ev(`window.palmier.settingsGet().then(function(v){ return v.layoutPreset })`)
assert(afterMedia.store === 'media' && afterMedia.settings === 'media', 'Media layout card moves the workspace and persists')
const backLabel = snap.layout[0].toUpperCase() + snap.layout.slice(1)
await ev(`(function(){ var g = document.querySelectorAll('.settings-pane .set-cards')[1]; if (!g) return 'no-group'; var b = g.children; for (var i = 0; i < b.length; i++) if (b[i].textContent.indexOf(${JSON.stringify(backLabel)}) === 0) b[i].click(); return 'x' })()`)
await sleep(600)
assert((await ev(`window.__palmierStore.getState().layoutPreset`)) === snap.layout, 'layout restored to ' + snap.layout)

// timeline color: swatch -> CSS var + settings + the drawn clip, then Reset All
if (Object.keys(snap.colors).length > 0) {
  await ev(`(function(){ var r = document.querySelector('.set-foot .btn'); if (r && !r.disabled) r.click(); return 'x' })()`)
  await sleep(400)
}
await ev(`(function(){ var s = document.querySelector('.set-color-row .ts-swatch'); if (!s) return 'no-swatch'; s.click(); return 'x' })()`)
await sleep(300)
const pop = await ev(`(function(){ var i = document.querySelector('.ts-color-pop input[type=color]'); if (!i) return 'no-pop'; var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(i, '#112233'); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); return 'set' })()`)
await sleep(700)
const colorState = JSON.parse(await ev(`JSON.stringify({
  var: document.documentElement.style.getPropertyValue('--tl-clip-video'),
  settings: null,
  clip: (function(){ var c = document.querySelector('.tl-clip.type-video'); return c ? getComputedStyle(c).backgroundColor : null })()
})`))
colorState.settings = await ev(`window.palmier.settingsGet().then(function(v){ return JSON.stringify(v.timelineClipColors) })`)
console.log('color state:', JSON.stringify(colorState), pop)
assert(colorState.var.toLowerCase() === '#112233', 'override reaches the --tl-clip-video custom property')
assert(colorState.settings === JSON.stringify({ video: '#112233' }), 'override persists to settings.timelineClipColors')
assert(colorState.clip === 'rgb(17, 34, 51)', 'a drawn video clip repaints with the override (' + colorState.clip + ')')

// close the swatch popover, then Reset All
await ev(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
await sleep(200)
await ev(`(function(){ var r = document.querySelector('.set-foot .btn'); if (!r || r.disabled) return 'disabled'; r.click(); return 'clicked' })()`)
await sleep(600)
const afterReset = JSON.parse(await ev(`JSON.stringify({
  var: document.documentElement.style.getPropertyValue('--tl-clip-video'),
  settings: null,
  clip: (function(){ var c = document.querySelector('.tl-clip.type-video'); return c ? getComputedStyle(c).backgroundColor : null })(),
  resetDisabled: (function(){ var r = document.querySelector('.set-foot .btn'); return r ? r.disabled : null })()
})`))
afterReset.settings = await ev(`window.palmier.settingsGet().then(function(v){ return JSON.stringify(v.timelineClipColors) })`)
assert(afterReset.var === '' && afterReset.settings === '{}' && afterReset.clip === 'rgb(43, 50, 69)' && afterReset.resetDisabled === true, 'Reset All clears the override, settings, the clip fill, and disables itself')

// --- Models -----------------------------------------------------------------------------
await clickTab('Models')
const models = JSON.parse(await ev(`JSON.stringify((function(){
  var h = document.querySelector('.settings-pane .set-honest')
  var q = document.querySelector('.settings-pane .set-search input')
  return { honest: h ? h.textContent : null, search: q ? { disabled: q.disabled, ph: q.placeholder } : null }
})())`))
assert(!!models.honest && models.honest.includes('No model runtime ships with this build'), 'Models pane is honestly empty')
assert(models.search && models.search.disabled && models.search.ph === 'Search models', 'model search bar present but disabled (no catalog)')

// --- Agent ------------------------------------------------------------------------------
await clickTab('Agent')
assert((await ev(`!!document.querySelector('.settings-dialog .modal-footer')`)) === true, 'Agent pane brings back the Save/Cancel footer')
const agent = JSON.parse(await ev(`JSON.stringify((function(){
  var sel = document.querySelector('.settings-pane select')
  var addr = document.querySelector('.settings-pane .set-mcp .addr, .settings-pane .set-mcp .stopped')
  var setup = [].some.call(document.querySelectorAll('.settings-pane button'), function(b){ return b.textContent.indexOf('Setup instructions') >= 0 })
  return { provider: sel ? sel.value : null, mcp: addr ? addr.textContent : null, setup: setup,
           dot: !!document.querySelector('.settings-pane .set-dot.on') }
})())`))
console.log('agent:', JSON.stringify(agent))
assert(agent.provider === snap.provider, 'provider field shows the persisted provider')
assert(agent.setup, 'Setup instructions link present')
assert(agent.dot && agent.mcp === 'Running on 127.0.0.1:19789', 'MCP status: running on 127.0.0.1:19789')

const mcpSw = `[aria-label="Enable MCP server"]`
await ev(`(function(){ document.querySelector('${mcpSw}').click(); return 'x' })()`)
await sleep(700)
const mcpOff = JSON.parse(await ev(`JSON.stringify({
  settings: null,
  stopped: !document.querySelector('.settings-pane .set-dot.on'),
  status: null
})`))
mcpOff.settings = await ev(`window.palmier.settingsGet().then(function(v){ return v.mcpEnabled })`)
mcpOff.status = await ev(`window.palmier.mcpStatus().then(function(s){ return JSON.stringify(s) })`)
assert(mcpOff.settings === false && mcpOff.stopped && JSON.parse(mcpOff.status).running === false, 'MCP toggle off: preference persisted, listener stopped, status row shows Stopped')

await ev(`(function(){ document.querySelector('${mcpSw}').click(); return 'x' })()`)
await sleep(700)
const mcpOn = JSON.parse(await ev(`JSON.stringify({ settings: null, running: !!document.querySelector('.settings-pane .set-dot.on'), status: null })`))
mcpOn.settings = await ev(`window.palmier.settingsGet().then(function(v){ return v.mcpEnabled })`)
mcpOn.status = await ev(`window.palmier.mcpStatus().then(function(s){ return JSON.stringify(s) })`)
assert(mcpOn.settings === true && mcpOn.running && JSON.parse(mcpOn.status).running === true, 'MCP toggle on again: preference + listener restored')

// --- Skills -----------------------------------------------------------------------------
await clickTab('Skills')
const skills = JSON.parse(await ev(`JSON.stringify((function(){
  var seg = [].map.call(document.querySelectorAll('.settings-pane .set-seg button'), function(b){ return { text: b.textContent, disabled: b.disabled } })
  var link = [].some.call(document.querySelectorAll('.settings-pane button'), function(b){ return b.textContent.indexOf('Browse Community Skills') >= 0 })
  var h = document.querySelector('.settings-pane .set-honest')
  return { seg: seg, link: link, honest: h ? h.textContent : null }
})())`))
assert(skills.seg.length === 2 && skills.seg.every((x) => x.disabled) && skills.seg[0].text === 'Installed (0)' && skills.seg[1].text === 'Community (0)', 'skills collections present and honestly empty')
assert(skills.link, 'Browse Community Skills link present')
assert(!!skills.honest && skills.honest.includes('manage_skills'), 'Skills honesty note names the unported tools')

// --- Storage ----------------------------------------------------------------------------
const dummyBefore = fs.existsSync(PROBE_FILE)
assert(dummyBefore, 'probe cache file exists before Clear cache')
await clickTab('Storage')
const st1 = JSON.parse(await ev(`JSON.stringify((function(){
  var p = document.querySelector('.set-mono-row .p')
  var n = document.querySelector('.set-mono-row .n')
  var btn = [].find.call(document.querySelectorAll('.settings-pane .btn'), function(b){ return b.textContent.indexOf('Clear cache') >= 0 })
  var honest = document.querySelector('.settings-pane .set-honest')
  return { path: p ? p.textContent : null, bytes: n ? n.textContent : null,
           btn: btn ? { disabled: btn.disabled, label: btn.textContent } : null,
           honest: honest ? honest.textContent : null }
})())`))
console.log('storage:', JSON.stringify(st1))
assert(!!st1.path && st1.path.replace(/\\/g, '/').endsWith('Documents/Palmier Pro'), 'storage root shown (' + st1.path + ')')
assert(/\d/.test(st1.bytes || '') && st1.bytes !== '0 B', 'cache size reported (' + st1.bytes + ')')
assert(st1.btn && !st1.btn.disabled, 'Clear cache enabled while there is something to clear')
assert(!!st1.honest && st1.honest.includes('no index size'), 'Storage ▸ Search is honestly empty')

await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.settings-pane .btn'), function(x){ return x.textContent.indexOf('Clear cache') >= 0 }); b.click(); return 'x' })()`)
await sleep(1200)
const st2 = JSON.parse(await ev(`JSON.stringify((function(){
  var n = document.querySelector('.set-mono-row .n')
  var btn = [].find.call(document.querySelectorAll('.settings-pane .btn'), function(b){ return b.textContent.indexOf('Clear') >= 0 })
  return { bytes: n ? n.textContent : null, btnDisabled: btn ? btn.disabled : null }
})())`))
assert(st2.bytes === '0 B' && st2.btnDisabled === true, 'Clear cache empties the folders and disables itself (' + st2.bytes + ')')
assert(!fs.existsSync(PROBE_FILE), 'probe cache file deleted from disk')

// --- close + restore --------------------------------------------------------------------
await ev(`(function(){ document.querySelector('.settings-dialog .modal-header .icon').click(); return 'x' })()`)
await sleep(400)
assert((await ev(`!!document.querySelector('.settings-dialog')`)) === false, 'dialog closes from the header ✕')

// colors back to the snapshot (through the store so the CSS vars follow)
if (Object.keys(snap.colors).length === 0) {
  await ev(`window.__palmierStore.getState().resetTimelineClipColors()`)
} else {
  await ev(`(function(){ var st = window.__palmierStore.getState(); var c = ${JSON.stringify(snap.colors)}; for (var k in c) st.setTimelineClipColor(k, c[k]); return 'x' })()`)
}
await sleep(400)
await ev(`window.palmier.settingsSet({ notificationsEnabled: ${JSON.stringify(snap.notif)} })`)
const final = JSON.parse(await ev(`JSON.stringify({
  colors: null,
  layout: window.__palmierStore.getState().layoutPreset,
  notif: null,
  mcp: null,
  varVideo: document.documentElement.style.getPropertyValue('--tl-clip-video')
})`))
final.colors = await ev(`window.palmier.settingsGet().then(function(v){ return JSON.stringify(v.timelineClipColors) })`)
final.notif = await ev(`window.palmier.settingsGet().then(function(v){ return v.notificationsEnabled })`)
final.mcp = await ev(`window.palmier.mcpStatus().then(function(s){ return s.running })`)
const snapColorsJson = JSON.stringify(snap.colors)
assert(final.colors === snapColorsJson, 'timeline colors restored to snapshot')
assert(final.layout === snap.layout, 'layout restored to snapshot')
assert(final.notif === snap.notif, 'notifications restored to snapshot')
assert(final.mcp === true && snap.mcp !== false, 'MCP listener running again')
if (Object.keys(snap.colors).length === 0) assert(final.varVideo === '', 'no leftover --tl-clip-* properties')

console.log(failures === 0 ? '\nSETTINGS WINDOW: ALL CHECKS PASSED' : `\n${failures} FAILURE(S)`)
ws.close()
process.exit(failures === 0 ? 0 : 1)
