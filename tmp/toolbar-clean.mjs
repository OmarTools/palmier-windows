// Toolbar-cleanup live check: the middle strip must carry timeline tools only, every
// removed global control must be gone, and the project name must live in the window title
// (which Electron copies to the native top bar). Also proves Export still opens and the
// tabs toggle still shows the strip, then restores both, and writes tmp/toolbar-clean.png.
import fs from 'node:fs'

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!t) { console.error('no editor target (is the dev app on 9333?)'); process.exit(1) }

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
let pass = 0
let fail = 0
const ok = (msg) => { pass++; console.log('  ok  ' + msg) }
const bad = (msg) => { fail++; console.error('  FAIL ' + msg) }
const check = (cond, msg) => cond ? ok(msg) : bad(msg)

const state = await ev(`(() => {
  const tb = document.querySelector('.toolbar')
  const buttons = [...document.querySelectorAll('.toolbar .btn')]
  return {
    hasToolbar: !!tb,
    headerHeight: tb ? Math.round(tb.getBoundingClientRect().height) : 0,
    labels: buttons.map((b) => b.textContent.trim()).filter(Boolean),
    titles: buttons.map((b) => b.getAttribute('title') || '').filter(Boolean),
    brand: !!document.querySelector('.brand, .brand-name, .brand-ed'),
    projectName: !!document.querySelector('.project-name'),
    mcpPill: !!document.querySelector('.mcp-pill'),
    avatar: !!document.querySelector('.acct-btn, .acct-wrap'),
    title: document.title,
    project: window.__palmierStore?.getState()?.snapshot?.projectName || '',
    dirty: !!window.__palmierStore?.getState()?.snapshot?.dirty
  }
})()`)

check(state.hasToolbar, 'editor toolbar present')
check(state.headerHeight > 0 && state.headerHeight < 60, `toolbar stays a compact strip (${state.headerHeight}px)`)
check(!state.brand, 'brand/program block removed from the middle bar')
check(!state.projectName, 'project-name label removed from the middle bar')
check(!state.mcpPill, 'MCP text/pill removed from the middle bar')
check(!state.avatar, 'profile/login avatar removed from the middle bar')

const expected = ['⧉', '↖', '✂', '↔', 'Split', '[', ']', 'T', '▾', 'Export', '−', '+']
check(JSON.stringify(state.labels) === JSON.stringify(expected),
  `toolbar carries only timeline tools: ${state.labels.join(' ')}`)
for (const gone of ['New', 'Open', 'Undo', 'Redo', 'Agent', 'Settings']) {
  check(!state.labels.includes(gone), `"${gone}" no longer duplicates the top-bar menu`)
}

check(state.project.length > 0 && state.title.includes(state.project),
  `project name moved to the window title (${JSON.stringify(state.title)})`)
check(state.title.includes('Palmier Pro'), 'program name moved to the window title')
check(state.dirty === state.title.startsWith('● '),
  `unsaved dot in the title matches the document (${state.dirty})`)

// Export is the one primary action kept in the strip.
await ev(`document.querySelector('.toolbar .btn.primary').click()`)
await sleep(250)
const exportOpen = await ev(`!!document.querySelector('.modal-backdrop') && !!document.querySelector('.ex-log, .ex-body, .export-sheet, .ex-title')`)
check(exportOpen === true, 'Export button still opens the export sheet')
await ev(`window.__palmierStore.getState().setExportOpen(false)`)
await sleep(200)
check((await ev(`!!document.querySelector('.modal-backdrop')`)) === false, 'export sheet closes again')

// The tab-strip toggle still works on this one-timeline project.
const before = await ev(`!!document.querySelector('.tl-tabbar')`)
await ev(`document.querySelector('.tabs-btn').click()`)
await sleep(200)
const shown = await ev(`!!document.querySelector('.tl-tabbar')`)
check(shown !== before, `tabs toggle still shows the strip (${before} -> ${shown})`)
await ev(`document.querySelector('.tabs-btn').click()`)
await sleep(200)
const restored = await ev(`!!document.querySelector('.tl-tabbar')`)
check(restored === before, `tabs toggle restores the strip (${shown} -> ${restored})`)

await sleep(150)
const shot = await call('Page.captureScreenshot', { format: 'png' })
fs.writeFileSync('tmp/toolbar-clean.png', Buffer.from(shot.data, 'base64'))
console.log(`  ..  wrote tmp/toolbar-clean.png (${fs.statSync('tmp/toolbar-clean.png').size} bytes)`)

console.log(`\nTOOLBAR-CLEAN ${fail ? 'FAIL' : 'PASS'} — ${pass} passed, ${fail} failed`)
ws.close()
process.exit(fail ? 1 : 0)
