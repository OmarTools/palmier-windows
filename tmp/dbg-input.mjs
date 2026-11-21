// Diagnose why NumField commits in the Inspector don't land: trace focus/draft/blur.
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

await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(function(){ return 'ok' })`)
await sleep(1200)
await ev(`window.__palmierStore.getState().select(['c4mntupze'])`)
await sleep(800)

// wrap run
await ev(`(function(){ var st = window.__palmierStore.getState(); window.__dbgOrigRun = st.run; window.__dbgCalls = []; window.__palmierStore.setState({ run: function(tool, args){ window.__dbgCalls.push({ tool: tool, args: JSON.parse(JSON.stringify(args || {})) }); return window.__dbgOrigRun(tool, args) } }); return 'wrapped' })()`)

const findInput = `(function(){
  var rows = [].slice.call(document.querySelectorAll('.inspector .ts-row'))
  var r = rows.find(function(x){ var l = x.querySelector('.ts-lbl'); return l && l.textContent.trim() === 'Size' })
  if (!r) return null
  return r.querySelector('input.fld-num')
})()`

// turn 1: focus + type
console.log('turn1:', await ev(`(function(){
  var el = ${findInput}
  if (!el) return 'no-input'
  var before = { value: el.value, visible: !!el.offsetParent }
  el.focus()
  var focused = document.activeElement === el
  var s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  s.call(el, '72')
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return JSON.stringify({ before: before, focused: focused })
})()`))
await sleep(250)
console.log('turn2 (post-input):', await ev(`(function(){
  var el = ${findInput}
  return JSON.stringify({ value: el && el.value, active: document.activeElement === el, activeTag: document.activeElement && document.activeElement.tagName, activeCls: document.activeElement && document.activeElement.className })
})()`))
// turn 3a: do native focus events work at all? temp element test
console.log('temp-focus:', await ev(`(function(){
  window.__ev = { focusin: 0, focusout: 0 }
  document.addEventListener('focusin', function(){ window.__ev.focusin++ }, true)
  document.addEventListener('focusout', function(){ window.__ev.focusout++ }, true)
  var t = document.createElement('input')
  t.type = 'text'
  document.body.appendChild(t)
  t.focus()
  var activeAfterFocus = document.activeElement === t
  t.blur()
  document.body.removeChild(t)
  return JSON.stringify({ activeAfterFocus: activeAfterFocus, ev: window.__ev, activeNow: document.activeElement && document.activeElement.tagName })
})()`))
// turn 3b: real blur on the Size input
console.log('turn3 (blur):', await ev(`(function(){
  var el = ${findInput}
  if (!el) return 'no-input'
  el.blur()
  return JSON.stringify({ wasActive: document.activeElement === el, ev: window.__ev })
})()`))
// turn 3c: synthetic focusout — does React's onBlur map it?
console.log('turn3c (synthetic focusout):', await ev(`(function(){
  var el = ${findInput}
  if (!el) return 'no-input'
  el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  return 'dispatched'
})()`))
await sleep(800)
console.log('turn4:', await ev(`JSON.stringify({ ev: window.__ev, err: window.__err, calls: window.__dbgCalls.filter(function(c){ return c.tool === 'update_text' || c.tool === 'set_clip_properties' }), value: (function(){ var el = ${findInput}; return el && el.value })() })`))
console.log('doc:', await ev(`(function(){ var tl = window.__palmierStore.getState().snapshot.doc.timelines[0]; var c = null; tl.tracks.forEach(function(tr){ tr.clips.forEach(function(x){ if (x.id === 'c4mntupze') c = x }) }); return JSON.stringify({ fontSize: c.textStyle && c.textStyle.fontSize }) })()`))

// restore
const n = JSON.parse(await ev(`JSON.stringify(window.__dbgCalls.filter(function(c){ return c.tool === 'update_text' || c.tool === 'set_clip_properties' }).length)`))
await ev(`(function(){ window.__palmierStore.setState({ run: window.__dbgOrigRun }); delete window.__dbgOrigRun; delete window.__dbgCalls; return 'ok' })()`)
for (let i = 0; i < n; i++) {
  await ev(`window.palmier.undo()`)
  await sleep(250)
}
console.log('done, undid', n)
ws.close()
process.exit(0)
