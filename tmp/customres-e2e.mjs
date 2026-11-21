// Item 2 verification — custom resolution end to end through the UI:
//  1. Project Settings (Inspector, nothing selected) → Resolution select carries the
//     `Custom…` entry; picking it opens the Custom Resolution sheet.
//  2. The sheet's bounds mirror the aspect sheet's: <2 → "at least 2 × 2", >8192 →
//     "must not exceed 8192", non-integers → "two whole numbers"; Apply stays disabled.
//  3. Valid values apply through `set_project_settings` {width,height}: exact even
//     sizes land verbatim, odd values round UP to even (evenSize), the select then
//     shows the live `W × H` readout, and the doc timeline agrees.
//  4. Restores the original size at the end. Screenshot: tmp/ui-87-customres-sheet.png.
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const tab = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!tab) {
  console.error('editor tab not found — is the dev app running?')
  process.exit(1)
}
const ws = new WebSocket(tab.webSocketDebuggerUrl)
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
const ev = async (expr) => {
  const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms, step = 300) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v && !String(v).startsWith('EXC') && v !== null) return v
    await sleep(step)
  }
  return null
}
let failures = 0
const ok = (m) => console.log('  ok  ' + m)
const bad = (m) => {
  failures++
  console.log('FAIL  ' + m)
}
const assert = (c, m) => (c ? ok(m) : bad(m))

// --- boot: store + project ------------------------------------------------------
const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'
const booted = await until(async () => {
  const r = await ev(`(function () {
    if (!(window.__palmierStore && window.__palmierStore.getState().snapshot)) return null
    return 'ready'
  })()`)
  return r === 'ready' ? r : null
}, 15000, 400)
if (booted !== 'ready') {
  const opened = await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(function (r) { return JSON.stringify(r) })`)
  console.log('projectOpen:', opened)
}
await until(async () => {
  const r = await ev(`(window.__palmierStore && window.__palmierStore.getState().snapshot && window.__palmierStore.getState().snapshot.doc) ? 'ready' : null`)
  return r === 'ready' ? r : null
}, 15000, 400)

const dims = () =>
  ev(`(function () {
    var st = window.__palmierStore.getState()
    var doc = st.snapshot.doc
    var tl = doc.timelines.find(function (t) { return t.id === st.activeTimelineId }) || doc.timelines[0]
    return JSON.stringify({ w: tl.width, h: tl.height, id: tl.id })
  })()`)
const orig = JSON.parse((await dims()) || '{}')
console.log('original timeline size:', orig.w, 'x', orig.h)

// Project Settings = Inspector with no selection (clear clips AND markers).
await ev(`window.__palmierStore.setState({ selection: [], markerSel: [], markerEditorId: null })`)
await sleep(300)

const findSelect = `(function () {
  var labels = document.querySelectorAll('aside.inspector label')
  for (var i = 0; i < labels.length; i++) {
    var span = labels[i].querySelector('span')
    if (span && span.textContent.trim() === 'Resolution') return labels[i].querySelector('select')
  }
  return null
})()`

// --- 1. the Custom… entry exists ------------------------------------------------
const hasCustom = await ev(`(function () {
  var sel = ${findSelect}
  if (!sel) return 'no-select'
  var opts = Array.prototype.map.call(sel.options, function (o) { return o.value + '|' + o.textContent.trim() })
  return JSON.stringify(opts)
})()`)
console.log('resolution options:', hasCustom)
assert(hasCustom !== 'no-select' && String(hasCustom).includes('__custom-res|Custom…'), 'Resolution select carries the "Custom…" entry')

// --- 2. pick it → sheet opens ---------------------------------------------------
await ev(`(function () {
  var sel = ${findSelect}
  var setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set
  setter.call(sel, '__custom-res')
  sel.dispatchEvent(new Event('change', { bubbles: true }))
})()`)
await sleep(300)
const sheetOpen = await ev(`(function () {
  var d = document.querySelector('.modal-backdrop .aspect-sheet')
  if (!d) return null
  return JSON.stringify({
    title: (d.querySelector('h2') || {}).textContent || '',
    err: d.querySelector('.sheet-error') ? d.querySelector('.sheet-error').textContent : null,
    res: d.querySelector('.sheet-res') ? d.querySelector('.sheet-res').textContent : null,
    applyDisabled: d.querySelector('.modal-footer .btn.primary').disabled
  })
})()`)
const s0 = JSON.parse(sheetOpen || '{}')
assert(s0.title === 'Custom Resolution', `sheet opens with the "Custom Resolution" title (got ${JSON.stringify(s0.title)})`)

const setInput = `(function (i, v) {
  var inputs = document.querySelectorAll('.modal.aspect-sheet .aspect-fields input.field-num')
  var el = inputs[i]
  var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(el, v)
  el.dispatchEvent(new Event('input', { bubbles: true }))
})`

// --- 3. bounds ------------------------------------------------------------------
const bounds = [
  { w: '1', h: '1080', expect: 'Resolution must be at least 2 × 2 pixels.' },
  { w: '9000', h: '1080', expect: 'Resolution must not exceed 8192 pixels on either edge.' },
  { w: 'abc', h: '1080', expect: 'Use two whole numbers of pixels, such as 1920 × 1080.' },
  { w: '1920.5', h: '1080', expect: 'Use two whole numbers of pixels, such as 1920 × 1080.' }
]
for (const b of bounds) {
  await ev(`${setInput}(0, ${JSON.stringify(b.w)})`)
  await ev(`${setInput}(1, ${JSON.stringify(b.h)})`)
  await sleep(200)
  const st = await ev(`(function () {
    var d = document.querySelector('.modal.aspect-sheet')
    if (!d) return 'no-sheet'
    return JSON.stringify({
      err: d.querySelector('.sheet-error') ? d.querySelector('.sheet-error').textContent : null,
      applyDisabled: d.querySelector('.modal-footer .btn.primary').disabled
    })
  })()`)
  const o = JSON.parse(st || '{}')
  assert(o.err === b.expect, `width ${b.w} → "${b.expect.slice(0, 40)}…" (got ${JSON.stringify(o.err)})`)
  assert(o.applyDisabled === true, `width ${b.w} → Apply disabled`)
}

// --- 4. exact even size applies verbatim ----------------------------------------
await ev(`${setInput}(0, '2560')`)
await ev(`${setInput}(1, '1080')`)
await sleep(250)
const valid = await ev(`(function () {
  var d = document.querySelector('.modal.aspect-sheet')
  return JSON.stringify({
    res: d.querySelector('.sheet-res') ? d.querySelector('.sheet-res').textContent : null,
    err: !!d.querySelector('.sheet-error'),
    applyDisabled: d.querySelector('.modal-footer .btn.primary').disabled
  })
})()`)
const v = JSON.parse(valid || '{}')
assert(v.err === false && v.applyDisabled === false, `2560 × 1080 valid → Apply enabled (valid=${JSON.stringify(v)})`)
assert(/Aspect/.test(v.res || ''), `aspect preview shows (got ${JSON.stringify(v.res)})`)

// Screenshot: sheet open with valid values.
const raiseWindows = () => {
  const ps = [
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\' -Name W -Namespace U | Out-Null;',
    'Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'
  ].join(' ')
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 15000 })
  } catch (e) {
    console.log('window raise skipped: ' + e.message)
  }
}
await call('Page.bringToFront').catch(() => {})
raiseWindows()
await sleep(600)
await call('Page.captureScreenshot', { format: 'png' }).catch(() => null)
await sleep(500)
const shot = await call('Page.captureScreenshot', { format: 'png' })
fs.writeFileSync('tmp/ui-87-customres-sheet.png', Buffer.from(shot.data, 'base64'))
ok('wrote tmp/ui-87-customres-sheet.png')

await ev(`(function () {
  var d = document.querySelector('.modal.aspect-sheet')
  d.querySelector('.modal-footer .btn.primary').click()
})()`)
const applied = await until(async () => {
  const d = JSON.parse((await dims()) || '{}')
  return d.w === 2560 && d.h === 1080 ? 'applied' : null
}, 5000, 250)
assert(applied === 'applied', `Apply lands exactly 2560 × 1080 in the doc (got ${JSON.parse((await dims()) || '{}').w}x${JSON.parse((await dims()) || '{}').h})`)
const sheetGone = await ev(`!document.querySelector('.modal.aspect-sheet')`)
assert(sheetGone === true, 'sheet closes after Apply')

// --- 5. odd values round UP to even ---------------------------------------------
await ev(`(function () {
  var sel = ${findSelect}
  var setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set
  setter.call(sel, '__custom-res')
  sel.dispatchEvent(new Event('change', { bubbles: true }))
})()`)
await sleep(250)
await ev(`${setInput}(0, '1279')`)
await ev(`${setInput}(1, '721')`)
await sleep(250)
await ev(`(function () {
  document.querySelector('.modal.aspect-sheet .modal-footer .btn.primary').click()
})()`)
const oddApplied = await until(async () => {
  const d = JSON.parse((await dims()) || '{}')
  return d.w === 1280 && d.h === 722 ? 'applied' : null
}, 5000, 250)
const nowDims = JSON.parse((await dims()) || '{}')
assert(oddApplied === 'applied', `odd 1279 × 721 rounds up to even 1280 × 722 (got ${nowDims.w}x${nowDims.h})`)

const readout = await ev(`(function () {
  var sel = ${findSelect}
  if (!sel) return 'no-select'
  return sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent.trim() : 'none'
})()`)
assert(readout === '1280 × 722', `Resolution select now reads the live custom size (got ${JSON.stringify(readout)})`)

// --- 6. restore original size ---------------------------------------------------
await ev(`window.__palmierStore.getState().run('set_project_settings', { width: ${orig.w}, height: ${orig.h} })`)
const restored = await until(async () => {
  const d = JSON.parse((await dims()) || '{}')
  return d.w === orig.w && d.h === orig.h ? 'restored' : null
}, 5000, 250)
assert(restored === 'restored', `original ${orig.w} × ${orig.h} restored`)

ws.close()
console.log(failures === 0 ? '\nCUSTOMRES-E2E: ALL CHECKS PASSED' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
