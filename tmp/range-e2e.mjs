/**
 * Timeline range-selection e2e (live app).
 *
 * 1. Shift-drag the ruler selects a range (normalized, visible fills/edges).
 * 2. Dragging the start edge moves only that edge; the end stays anchored.
 * 3. `I`/`O` mark start/end at the playhead.
 * 4. `M` creates a range marker with the selected duration, then clears the range.
 * 5. Escape clears a range.
 * 6. Scratch project is removed and the user's Smoke project reopened.
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MCP = 'http://127.0.0.1:19789/mcp'
const USER_PROJECT = 'Smoke 1791374140185'
const projectName = `Range Verify ${Date.now()}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let sid = null
let seq = 0
let failures = 0

const check = (label, ok, detail) => {
  if (ok) console.log(`  \u2713 ${label}`)
  else {
    failures++
    console.log(`  \u2717 ${label}${detail !== undefined ? ` \u2014 ${String(detail).slice(0, 800)}` : ''}`)
  }
}

async function rpc(method, params, { notification = false } = {}) {
  const body = { jsonrpc: '2.0', method, params }
  if (!notification) body.id = ++seq
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(MCP, { method: 'POST', headers, body: JSON.stringify(body) })
  const s = res.headers.get('mcp-session-id')
  if (s) sid = s
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  const head = text.trimStart()
  if (head.startsWith('data:') || head.startsWith('event:')) {
    const payload = head.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args })
  const content = r?.result?.content ?? []
  const text = content.find((c) => c.type === 'text')?.text ?? ''
  const isError = r?.result?.isError === true
  let payload = null
  try { payload = JSON.parse(text) } catch { /* not JSON */ }
  return { isError, text, payload }
}

async function connectEditor() {
  const deadline = Date.now() + 30000
  let target = null
  while (Date.now() < deadline) {
    const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json()
    target = targets.find((t) => t.type === 'page' && /localhost:5174\/$/.test(t.url))
    if (target) break
    await sleep(500)
  }
  if (!target) throw new Error('editor page not found')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
    }
  })
  const callCdp = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const n = ++id
      const timer = setTimeout(() => { pending.delete(n); reject(new Error(`timeout ${method}`)) }, timeoutMs)
      pending.set(n, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) }
      })
      ws.send(JSON.stringify({ id: n, method, params }))
    })
  await callCdp('Runtime.enable')
  return {
    async eval(expression) {
      const out = await callCdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (out?.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text ?? 'evaluate failed')
      return out?.result?.value
    },
    close() { ws.close() }
  }
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'range-e2e', version: '1' } })
  await rpc('notifications/initialized', {}, { notification: true })

  console.log('\n- 1. scratch project -')
  const created = await call('manage_project', { action: 'create', name: projectName, fps: 30, aspectRatio: '16:9', quality: '720p' })
  check('create scratch project', !created.isError, created.text.slice(0, 300))
  const sized = await call('set_project_settings', { width: 640, height: 360 })
  check('set project 640x360', !sized.isError, sized.text.slice(0, 300))
  // The ruler clamps to the timeline's reach; an empty project has no frames to select.
  const span = await call('add_texts', {
    entries: [{ startFrame: 0, endFrame: 600, content: 'RANGE' }]
  })
  check('add a 600-frame clip', !span.isError, span.text.slice(0, 300))

  const ed = await connectEditor()
  let marker = null
  try {
    await sleep(800)
    const ruler = JSON.parse(await ed.eval(`(() => {
      const el = document.querySelector('.tl-ruler')
      if (!el) return 'null'
      const r = el.getBoundingClientRect()
      return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height })
    })()`))
    check('ruler found', !!ruler && ruler.w > 100, JSON.stringify(ruler))

    console.log('\n- 2. shift-drag selects a range -')
    await ed.eval(`(() => {
      const el = document.querySelector('.tl-ruler')
      const r = el.getBoundingClientRect()
      const opts = (x) => ({ bubbles: true, cancelable: true, button: 0, clientX: r.left + x, clientY: r.top + 12 })
      el.dispatchEvent(new MouseEvent('mousedown', { ...opts(60), shiftKey: true }))
      window.dispatchEvent(new MouseEvent('mousemove', opts(240)))
      window.dispatchEvent(new MouseEvent('mouseup', opts(240)))
    })()`)
    await sleep(350)
    const range1 = JSON.parse(await ed.eval(`JSON.stringify(window.__palmierStore.getState().rangeSel)`))
    check('range selection exists', !!range1, JSON.stringify(range1))
    check('range is ordered and non-empty', range1 && range1.endFrame > range1.startFrame, JSON.stringify(range1))
    const ui1 = JSON.parse(await ed.eval(`JSON.stringify((() => {
      const ruler = document.querySelector('.tl-range-ruler')
      const lanes = document.querySelector('.tl-range-lanes')
      const edges = document.querySelectorAll('.tl-range-edge').length
      return { ruler: !!ruler, lanes: !!lanes, edges }
    })())`))
    check('ruler fill, lane fill and two edges render', ui1.ruler && ui1.lanes && ui1.edges === 2, JSON.stringify(ui1))
    const width1 = await ed.eval(`document.querySelector('.tl-range-ruler')?.getBoundingClientRect().width ?? -1`)
    check('ruler fill has the selected width', Math.abs(width1 - (range1.endFrame - range1.startFrame) * (await ed.eval(`window.__palmierStore.getState().zoom`))) < 2, `${width1}`)

    console.log('\n- 3. dragging the start edge moves only it -')
    const zoom = await ed.eval(`window.__palmierStore.getState().zoom`)
    await ed.eval(`(() => {
      const el = document.querySelector('.tl-ruler')
      const r = el.getBoundingClientRect()
      const z = window.__palmierStore.getState().zoom
      const start = window.__palmierStore.getState().rangeSel.startFrame
      const opts = (x) => ({ bubbles: true, cancelable: true, button: 0, clientX: r.left + x, clientY: r.top + 12 })
      el.dispatchEvent(new MouseEvent('mousedown', opts(start * z + 2)))
      window.dispatchEvent(new MouseEvent('mousemove', opts(start * z + 30)))
      window.dispatchEvent(new MouseEvent('mouseup', opts(start * z + 30)))
    })()`)
    await sleep(350)
    const range2 = JSON.parse(await ed.eval(`JSON.stringify(window.__palmierStore.getState().rangeSel)`))
    check('end stayed anchored', range2 && range2.endFrame === range1.endFrame, `before=${JSON.stringify(range1)} after=${JSON.stringify(range2)}`)
    check('start moved right', range2 && range2.startFrame > range1.startFrame, `before=${range1.startFrame} after=${range2?.startFrame}`)

    console.log('\n- 4. I / O mark the playhead -')
    await ed.eval(`window.__palmierStore.getState().setPlayhead(100)`)
    await sleep(120)
    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true }))`)
    await sleep(150)
    await ed.eval(`window.__palmierStore.getState().setPlayhead(200)`)
    await sleep(120)
    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', bubbles: true }))`)
    await sleep(250)
    const range3 = JSON.parse(await ed.eval(`JSON.stringify(window.__palmierStore.getState().rangeSel)`))
    check('I/O set a 100-200 range', range3 && range3.startFrame === 100 && range3.endFrame === 200, JSON.stringify(range3))

    console.log('\n- 5. M creates a range marker -')
    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }))`)
    await sleep(700)
    const tl = await call('get_timeline', {})
    const markers = tl.payload?.markers ?? []
    marker = markers.find((m) => m.durationFrames === 100)
    check('marker spans the selected range', !!marker, JSON.stringify(markers).slice(0, 600))
    const afterMark = JSON.parse(await ed.eval(`JSON.stringify(window.__palmierStore.getState().rangeSel)`))
    check('range cleared after the marker create', afterMark === null, JSON.stringify(afterMark))

    console.log('\n- 6. Escape clears a range -')
    await ed.eval(`window.__palmierStore.getState().setRangeSel({ startFrame: 10, endFrame: 90 })`)
    await sleep(150)
    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await sleep(200)
    const range4 = JSON.parse(await ed.eval(`JSON.stringify(window.__palmierStore.getState().rangeSel)`))
    check('Escape cleared the range', range4 === null, JSON.stringify(range4))
  } finally {
    ed.close()
  }

  console.log('\n- 7. cleanup -')
  if (marker) await call('manage_markers', { action: 'delete', markerId: marker.markerId ?? marker.id })
  const projectPath = created.payload?.path
  if (projectPath) fs.rmSync(projectPath, { recursive: true, force: true })
  check('scratch package deleted', !projectPath || !fs.existsSync(projectPath), projectPath)
  const back = await call('manage_project', { action: 'open', name: USER_PROJECT })
  check(`reopen ${USER_PROJECT}`, !back.isError, back.text.slice(0, 400))

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

