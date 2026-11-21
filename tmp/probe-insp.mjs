// Exercise the Inspector's new TextTab wiring on Smoke's text clip c4mntupze:
// structure, font hover (must NOT call the tool door), Size/Position/Fill/Tilt/Animation
// commits (one call each), fill gating, then undo every probe commit.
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

// `--reload`: fresh page load so the probe always sees the current source (a stale
// Fast Refresh state after many HMR edits otherwise renders the old panel).
if (process.argv.includes('--reload')) {
  await call('Page.reload', {})
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    if ((await ev('!!window.__palmierStore')) === true) break
  }
  await sleep(800)
}

let failures = 0
const ok = (msg) => console.log('  ok  ' + msg)
const bad = (msg) => {
  failures++
  console.log('FAIL  ' + msg)
}

// --- open Smoke + select the text clip -------------------------------------------------
const opened = await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(function(r){ return JSON.stringify(r) }).catch(function(e){ return 'THREW ' + String(e) })`)
console.log('open:', opened)
await sleep(1200)
await ev(`window.__palmierStore.getState().select(['c4mntupze'])`)
await sleep(700)

// --- structure --------------------------------------------------------------------------
const dom = JSON.parse(await ev(`JSON.stringify((function(){
  var strip = function(e){ return e.textContent.replace(/^[▸▾]\\s*/, '').trim() }
  var heads = [].map.call(document.querySelectorAll('.inspector .insp-head'), strip)
  var labels = [].map.call(document.querySelectorAll('.inspector .ts-lbl'), function(e){ return e.textContent.trim() })
  var ta = document.querySelector('.inspector textarea.field-text')
  var animSel = (function(){ var s = [].find.call(document.querySelectorAll('.inspector select'), function(x){ return x.parentNode.textContent.indexOf('Preset') === 0 }); return s ? s.value : null })()
  var hl = [].some.call(document.querySelectorAll('.inspector .ts-lbl'), function(e){ return e.textContent.trim() === 'Highlight' })
  return { heads: heads, labels: labels, ta: ta ? { disabled: ta.disabled, value: ta.value } : null, animSel: animSel, hl: hl }
})())`))
console.log('structure:', JSON.stringify(dom))
if (!dom.ta) bad('content textarea missing')
else {
  ok('Text group: content field present (value "' + String(dom.ta.value).slice(0, 24) + '")')
  if (dom.ta.disabled) bad('textarea disabled on a single selection')
}
for (const need of ['Font', 'Style', 'Size', 'Width', 'Height', 'Tracking', 'Line Spacing', 'Font Case', 'Alignment', 'Position', 'Tilt', 'Rotation', 'Fill', 'Color', 'Opacity', 'Blur']) {
  if (!dom.labels.includes(need)) bad('style row missing: ' + need)
}
if (dom.labels.includes('Highlight')) bad('Highlight row should be absent at preset none')
if (dom.animSel !== 'none' && dom.animSel !== null) console.log('note: animation preset is ' + dom.animSel + ' (was not none to begin with)')
ok('rows present: ' + dom.labels.join(', '))
for (const g of ['Text', 'Style', 'Outline', 'Shadow', 'Background', 'Animation']) {
  if (!dom.heads.includes(g)) bad('section/group missing: ' + g)
}
if (failures === 0) ok('sections: ' + dom.heads.join(', '))

// --- wrap run to count calls ------------------------------------------------------------
const wrapped = await ev(`(function(){
  if (window.__inspOrigRun) return 'already'
  var st = window.__palmierStore.getState()
  window.__inspOrigRun = st.run
  window.__inspCalls = []
  window.__palmierStore.setState({ run: function(tool, args){ window.__inspCalls.push({ tool: tool, args: JSON.parse(JSON.stringify(args || {})) }); return window.__inspOrigRun(tool, args) } })
  return 'wrapped'
})()`)
if (wrapped !== 'wrapped') bad('could not wrap run: ' + wrapped)

// React keeps the NumField draft in state, so focus/set/blur must be separate turns —
// one turn and blur reads the stale (null) draft and skips the commit. This environment
// fires NO native focus events (CDP/occlusion quirk: focusin/focusout stay 0), so the
// commit is triggered with a synthetic bubbling focusout, which React maps to onBlur.
const focusField = (rowLabel, idx, value) => ev(`(function(){
  var rows = [].slice.call(document.querySelectorAll('.inspector .ts-row'))
  var r = rows.find(function(x){ var l = x.querySelector('.ts-lbl'); return l && l.textContent.trim() === ${JSON.stringify(rowLabel)} })
  if (!r) return 'no-row'
  var inputs = r.querySelectorAll('input.fld-num')
  var inp = inputs[${idx}]
  if (!inp) return 'no-input'
  if (!inp.offsetParent) return 'not-visible'
  inp.focus()
  var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(inp, ${JSON.stringify(String(value))})
  inp.dispatchEvent(new Event('input', { bubbles: true }))
  return 'set'
})()`)
const blurRow = (rowLabel) => ev(`(function(){
  var rows = [].slice.call(document.querySelectorAll('.inspector .ts-row'))
  var r = rows.find(function(x){ var l = x.querySelector('.ts-lbl'); return l && l.textContent.trim() === ${JSON.stringify(rowLabel)} })
  if (!r) return 'no-row'
  var el = r.querySelector('input.fld-num')
  if (!el) return 'no-input'
  el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  return 'blurred'
})()`)
const commitField = async (rowLabel, idx, value) => {
  const s = await focusField(rowLabel, idx, value)
  await sleep(150)
  const b = await blurRow(rowLabel)
  return s + '/' + b
}

const docState = () => ev(`JSON.stringify((function(){
  var tl = window.__palmierStore.getState().snapshot.doc.timelines[0]
  var c = null
  tl.tracks.forEach(function(tr){ tr.clips.forEach(function(x){ if (x.id === 'c4mntupze') c = x }) })
  if (!c) return { miss: true }
  return { fontSize: c.textStyle && c.textStyle.fontSize, fontName: c.textStyle && c.textStyle.fontName,
           cx: c.transform.centerX, rx: c.transform.rotationX, fill: c.textFillMode || 'color',
           anim: c.textAnimation ? c.textAnimation.preset : 'none', calls: window.__inspCalls }
})())`)

// --- font menu: hover must not call, pick must ------------------------------------------------
const fontOpen = await ev(`(function(){ var b = document.querySelector('.inspector .ts-font-btn'); if (!b) return 'no-btn'; b.click(); return 'clicked' })()`)
await sleep(250)
if ((await ev(`!!document.querySelector('.inspector .ts-font-menu')`)) !== true) bad('font menu did not open: ' + fontOpen)
await ev(`(function(){ var it = [].find.call(document.querySelectorAll('.inspector .ts-font-item'), function(x){ return x.textContent.indexOf('Verdana') >= 0 }); it.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return 'hover' })()`)
await sleep(200)
let calls = JSON.parse(await ev(`JSON.stringify(window.__inspCalls)`))
const writes = (arr) => arr.filter((c) => c.tool === 'update_text' || c.tool === 'set_clip_properties')
if (writes(calls).length !== 0) bad('font hover created tool calls: ' + JSON.stringify(calls))
else ok('font hover: no tool call (no live-apply pass)')
await ev(`(function(){ var it = [].find.call(document.querySelectorAll('.inspector .ts-font-item'), function(x){ return x.textContent.indexOf('Verdana') >= 0 }); it.click(); return 'pick' })()`)
await sleep(700)
let st = JSON.parse(await docState())
const pickCalls = writes(st.calls || [])
if (pickCalls.length !== 1 || pickCalls[0].tool !== 'update_text' || !pickCalls[0].args.style || pickCalls[0].args.style.fontName !== 'Verdana') {
  bad('font pick: expected 1 update_text with fontName Verdana, got ' + JSON.stringify(pickCalls))
} else if (st.fontName !== 'Verdana') bad('font pick did not reach the doc: ' + st.fontName)
else ok('font pick: one update_text, font Verdana landed')

// --- Size commit ----------------------------------------------------------------------
const sizeRes = await commitField('Size', 0, 72)
await sleep(700)
st = JSON.parse(await docState())
if (st.fontSize !== 72) bad('Size commit (' + sizeRes + '): doc fontSize ' + st.fontSize)
else ok('Size row commits fontSize 72 (auto-fit path via update_text)')

// --- Position commit -------------------------------------------------------------------
const posRes = await commitField('Position', 0, 0.6)
await sleep(700)
st = JSON.parse(await docState())
if (Math.abs((st.cx ?? 0) - 0.6) > 1e-9) bad('Position commit (' + posRes + '): doc centerX ' + st.cx)
else ok('Position row commits transform.centerX 0.6')

// --- Tilt commit (update_text transform) ------------------------------------------------
const tiltRes = await commitField('Tilt', 0, 30)
await sleep(700)
st = JSON.parse(await docState())
if (st.rx !== 30) bad('Tilt commit (' + tiltRes + '): doc rotationX ' + st.rx)
else ok('Tilt row commits update_text transform.rotationX 30')

// --- Fill gating -----------------------------------------------------------------------
const setFill = (v) => ev(`(function(){
  var rows = [].slice.call(document.querySelectorAll('.inspector .ts-row'))
  var r = rows.find(function(x){ var l = x.querySelector('.ts-lbl'); return l && l.textContent.trim() === 'Fill' })
  if (!r) return 'no-row'
  var sel = r.querySelector('select')
  sel.value = ${JSON.stringify(v)}
  sel.dispatchEvent(new Event('change', { bubbles: true }))
  return 'set'
})()`)
await setFill('inverted')
await sleep(700)
const gated = JSON.parse(await ev(`JSON.stringify((function(){
  var strip = function(e){ return e.textContent.replace(/^[▸▾]\\s*/, '').trim() }
  var labels = [].map.call(document.querySelectorAll('.inspector .ts-lbl'), function(e){ return e.textContent.trim() })
  var heads = [].map.call(document.querySelectorAll('.inspector .insp-head'), strip)
  return { colorRow: labels.indexOf('Color') >= 0, outline: heads.indexOf('Outline') >= 0, shadow: heads.indexOf('Shadow') >= 0, background: heads.indexOf('Background') >= 0 }
})())`))
if (gated.colorRow || gated.outline || gated.shadow || gated.background) bad('fill=inverted should hide Color + decoration groups, got ' + JSON.stringify(gated))
else ok('fill inverted: Color row and Outline/Shadow/Background hidden')
await setFill('color')
await sleep(700)
const ungated = JSON.parse(await ev(`JSON.stringify((function(){
  var strip = function(e){ return e.textContent.replace(/^[▸▾]\\s*/, '').trim() }
  var labels = [].map.call(document.querySelectorAll('.inspector .ts-lbl'), function(e){ return e.textContent.trim() })
  var heads = [].map.call(document.querySelectorAll('.inspector .insp-head'), strip)
  return { colorRow: labels.indexOf('Color') >= 0, outline: heads.indexOf('Outline') >= 0 }
})())`))
if (!ungated.colorRow || !ungated.outline) bad('fill=color should restore Color + Outline, got ' + JSON.stringify(ungated))
else ok('fill color: controls restored')

// --- Animation + highlight row ---------------------------------------------------------
const setAnim = (v) => ev(`(function(){
  var s = [].find.call(document.querySelectorAll('.inspector select'), function(x){ return x.parentNode.textContent.indexOf('Preset') === 0 })
  if (!s) return 'no-select'
  s.value = ${JSON.stringify(v)}
  s.dispatchEvent(new Event('change', { bubbles: true }))
  return 'set'
})()`)
await setAnim('wordReveal')
await sleep(700)
const hl = JSON.parse(await ev(`JSON.stringify((function(){
  var labels = [].map.call(document.querySelectorAll('.inspector .ts-lbl'), function(e){ return e.textContent.trim() })
  return { hl: labels.indexOf('Highlight') >= 0 }
})())`))
if (!hl.hl) bad('wordReveal should show the Highlight row')
else ok('Animation wordReveal: Highlight row appears')
await setAnim('none')
await sleep(500)

// --- batch: textarea disabled ----------------------------------------------------------
const batchIds = JSON.parse(await ev(`JSON.stringify((function(){\n  var tl = window.__palmierStore.getState().snapshot.doc.timelines[0]\n  var out = []\n  tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){ out.push(c.id) }) })\n  return out.slice(0, 2)\n})())`))
if (batchIds.length < 2) {
  bad('need at least two clips for the batch check, got ' + JSON.stringify(batchIds))
} else {
  await ev(`window.__palmierStore.getState().select(${JSON.stringify(batchIds)})`)
  await sleep(700)
  const batch = JSON.parse(await ev(`JSON.stringify((function(){ var ta = document.querySelector('.inspector textarea.field-text'); return { disabled: ta ? ta.disabled : null } })())`))
  if (batch.disabled !== true) bad('batch selection should disable the content field, got ' + JSON.stringify(batch))
  else ok('batch selection: content field disabled + dimmed')
  await ev(`window.__palmierStore.getState().select(['c4mntupze'])`)
}
await sleep(400)

// --- content draft commit --------------------------------------------------------------
const contentRes = await ev(`(function(){
  var ta = document.querySelector('.inspector textarea.field-text')
  if (!ta) return 'no-textarea'
  if (!ta.offsetParent) return 'not-visible'
  ta.focus()
  var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  setter.call(ta, 'Edited by probe')
  ta.dispatchEvent(new Event('input', { bubbles: true }))
  return 'edited'
})()`)
await sleep(150)
await ev(`(function(){
  var ta = document.querySelector('.inspector textarea.field-text')
  if (!ta) return 'no-textarea'
  ta.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  return 'blurred'
})()`)
await sleep(700)
st = JSON.parse(await docState())
const contentCall = (st.calls || []).filter(function(c){ return c.tool === 'update_text' && typeof c.args.content === 'string' })
if (contentCall.length !== 1 || contentCall[0].args.content !== 'Edited by probe') bad('content blur commit: ' + contentRes + ' ' + JSON.stringify(st.calls))
else ok('content field: one update_text on blur with the draft text')

// --- cleanup: unwrap + undo every probe commit ----------------------------------------
const count = JSON.parse(await ev(`JSON.stringify(window.__inspCalls.filter(function(c){ return c.tool === 'update_text' || c.tool === 'set_clip_properties' }).length)`))
await ev(`(function(){ window.__palmierStore.setState({ run: window.__inspOrigRun }); delete window.__inspOrigRun; delete window.__inspCalls; return 'unwrapped' })()`)
for (let i = 0; i < count; i++) {
  await ev(`window.palmier.undo()`)
  await sleep(250)
}
await sleep(600)
const final = JSON.parse(await ev(`JSON.stringify((function(){
  var tl = window.__palmierStore.getState().snapshot.doc.timelines[0]
  var c = null
  tl.tracks.forEach(function(tr){ tr.clips.forEach(function(x){ if (x.id === 'c4mntupze') c = x }) })
  return { fontSize: c.textStyle && c.textStyle.fontSize, fontName: c.textStyle && c.textStyle.fontName,
           cx: c.transform.centerX, rx: c.transform.rotationX, fill: c.textFillMode || 'color',
           anim: c.textAnimation ? c.textAnimation.preset : 'none', content: c.textContent, undone: ${count} }
})())`))
console.log('after undo:', JSON.stringify(final))
if (
  final.content === 'Edited by probe' ||
  final.fontName === 'Verdana' ||
  final.rx !== 0 ||
  final.fontSize !== 96 ||
  Math.abs((final.cx ?? 0) - 0.27109375) > 1e-9 ||
  final.anim !== 'none' ||
  final.fill !== 'color'
) {
  bad('undo did not restore the clip')
} else ok('cleanup: every probe commit undone (clip back to its original state)')

console.log(failures === 0 ? '\nINSPECTOR TEXT TAB: ALL CHECKS PASSED' : `\n${failures} FAILURE(S)`)
ws.close()
process.exit(failures === 0 ? 0 : 1)
