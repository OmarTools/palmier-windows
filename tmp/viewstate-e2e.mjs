/**
 * Per-timeline view state e2e (live app).
 *
 * Two timelines with distinct playheads, zoom scales and horizontal scrolls. The test
 * switches by clicking the tab strip (user path) and by `set_active_timeline` (agent
 * path), reads the rendered DOM after each switch, then closes the project (which saves)
 * and checks `project.json.viewStates` on disk. The scratch package is deleted and the
 * previous `Smoke` project is reopened.
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MCP = 'http://127.0.0.1:19789/mcp'
const USER_PROJECT = 'Smoke 1791374140185'
const projectName = `View State Verify ${Date.now()}`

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
      if (out?.exceptionDetails) throw new Error(out.exceptionDetails.text ?? 'evaluate failed')
      return out?.result?.value
    },
    close() { ws.close() }
  }
}

const TOTAL = { one: 900, two: 1800 }

function readStateExpr(total) {
  return `JSON.stringify((() => {
    const sc = document.querySelector('.tl-scroll')
    const inner = document.querySelector('.tl-inner')
    if (!sc || !inner) return { error: 'no timeline' }
    const head = parseFloat(getComputedStyle(sc).getPropertyValue('--head')) || 0
    const width = parseFloat(inner.style.width) || 0
    const zoom = (width - head - 400) / ${total}
    const ph = document.querySelector('.tl-playhead')
    const left = ph ? parseFloat(ph.style.left) : null
    const active = [...document.querySelectorAll('.tl-tab')]
      .find((e) => e.classList.contains('active'))?.querySelector('.tl-tab-name')?.textContent.trim() || null
    return {
      active, head, width,
      zoom: Math.round(zoom * 1000) / 1000,
      left: left === null ? null : Math.round(left * 100) / 100,
      playheadFrame: left === null ? null : Math.round(((left - head) / zoom) * 100) / 100,
      scroll: Math.round(sc.scrollLeft * 100) / 100,
      scrollMax: Math.round((sc.scrollWidth - sc.clientWidth) * 100) / 100
    }
  })())`
}

function tabClickExpr(name) {
  return `(() => {
    const el = [...document.querySelectorAll('.tl-tab')]
      .find((e) => e.querySelector('.tl-tab-name')?.textContent.trim() === ${JSON.stringify(name)})
    if (!el) return 'missing'
    el.click()
    return 'clicked'
  })()`
}

function seekExpr(frame, total) {
  return `(() => {
    const sc = document.querySelector('.tl-scroll')
    const inner = document.querySelector('.tl-inner')
    const ruler = document.querySelector('.tl-ruler')
    if (!sc || !inner || !ruler) return 'missing'
    const head = parseFloat(getComputedStyle(sc).getPropertyValue('--head')) || 0
    const width = parseFloat(inner.style.width) || 0
    const zoom = (width - head - 400) / ${total}
    const r = ruler.getBoundingClientRect()
    const x = r.left + ${frame} * zoom
    const y = r.top + r.height / 2
    ruler.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }))
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: x, clientY: y }))
    return JSON.stringify({ zoom })
  })()`
}

function wheelZoomExpr(deltaY) {
  return `(() => {
    const sc = document.querySelector('.tl-scroll')
    if (!sc) return 'missing'
    const r = sc.getBoundingClientRect()
    sc.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaY: ${deltaY}, altKey: true,
      clientX: r.left + 220, clientY: r.top + 40
    }))
    return 'ok'
  })()`
}

function scrollExpr(x) {
  return `(() => {
    const sc = document.querySelector('.tl-scroll')
    if (!sc) return 'missing'
    sc.scrollLeft = ${x}
    return sc.scrollLeft
  })()`
}

async function waitActive(ed, name, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = JSON.parse(await ed.eval(readStateExpr(name === 'Timeline 1' ? TOTAL.one : TOTAL.two)))
    if (last?.active === name) return last
    await sleep(200)
  }
  throw new Error(`tab ${name} never became active (last: ${JSON.stringify(last)})`)
}

function near(a, b, tolerance) {
  return typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= tolerance
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'viewstate-e2e', version: '1' } })
  await rpc('notifications/initialized', {}, { notification: true })

  console.log('\n- 1. scratch project with two timelines -')
  const created = await call('manage_project', { action: 'create', name: projectName, fps: 30, aspectRatio: '16:9', quality: '720p' })
  check('create scratch project', !created.isError, created.text)
  const projectPath = created.payload?.path
  check('project path returned', typeof projectPath === 'string' && projectPath.endsWith('.palmier'), projectPath)

  const sized = await call('set_project_settings', { width: 640, height: 360 })
  check('set project 640x360', !sized.isError, sized.text)

  const t1info = await call('get_timeline', {})
  const t1id = t1info.payload?.activeTimelineId
  check('timeline 1 id', typeof t1id === 'string', t1info.text.slice(0, 300))

  const text1 = await call('add_texts', { entries: [{ startFrame: 0, endFrame: TOTAL.one, content: 'Timeline One' }] })
  check('add text to timeline 1', !text1.isError, text1.text.slice(0, 300))

  const t2 = await call('create_timeline', { name: 'Timeline 2' })
  const t2id = t2.payload?.timelineId
  check('create timeline 2', !t2.isError && typeof t2id === 'string', t2.text.slice(0, 300))

  const text2 = await call('add_texts', { entries: [{ startFrame: 0, endFrame: TOTAL.two, content: 'Timeline Two' }] })
  check('add text to timeline 2', !text2.isError, text2.text.slice(0, 300))

  const backTo1 = await call('set_active_timeline', { timelineId: t1id })
  check('activate timeline 1', !backTo1.isError, backTo1.text.slice(0, 300))

  let ed = await connectEditor()
  try {
    const start = await waitActive(ed, 'Timeline 1')
    check('renderer opened timeline 1 at the default 4 px/frame', near(start.zoom, 4, 0.06), JSON.stringify(start))

    console.log('\n- 2. timeline 1: seek 30, zoom in, scroll right -')
    await ed.eval(seekExpr(30, TOTAL.one))
    await sleep(350)
    await ed.eval(wheelZoomExpr(-100))
    await sleep(350)
    await ed.eval(scrollExpr(180))
    await sleep(450)
    const s1 = JSON.parse(await ed.eval(readStateExpr(TOTAL.one)))
    check('timeline 1 playhead is frame 30', near(s1.playheadFrame, 30, 0.6), JSON.stringify(s1))
    check('timeline 1 zoomed past 4', s1.zoom > 4.5, JSON.stringify(s1))
    check('timeline 1 scrolled right', s1.scroll > 100, JSON.stringify(s1))

    console.log('\n- 3. timeline 2: seek 120, zoom out, scroll a little -')
    await ed.eval(tabClickExpr('Timeline 2'))
    const t2start = await waitActive(ed, 'Timeline 2')
    check('tab click switched to timeline 2', t2start.active === 'Timeline 2', JSON.stringify(t2start))
    check('timeline 2 opened at the default scale (no saved state)', near(t2start.zoom, 4, 0.06), JSON.stringify(t2start))
    check('timeline 2 opened at frame 0', near(t2start.playheadFrame, 0, 0.6), JSON.stringify(t2start))

    await ed.eval(seekExpr(120, TOTAL.two))
    await sleep(350)
    await ed.eval(wheelZoomExpr(100))
    await sleep(350)
    await ed.eval(scrollExpr(60))
    await sleep(450)
    const s2 = JSON.parse(await ed.eval(readStateExpr(TOTAL.two)))
    check('timeline 2 playhead is frame 120', near(s2.playheadFrame, 120, 0.6), JSON.stringify(s2))
    check('timeline 2 zoomed below 4', s2.zoom < 3.5, JSON.stringify(s2))
    check('timeline 2 scroll recorded', s2.scroll > 20, JSON.stringify(s2))

    console.log('\n- 4. click back to timeline 1 -')
    await ed.eval(tabClickExpr('Timeline 1'))
    const r1 = await waitActive(ed, 'Timeline 1')
    check('tab click restored timeline 1 playhead 30', near(r1.playheadFrame, 30, 0.6), JSON.stringify(r1))
    check('tab click restored timeline 1 zoom', near(r1.zoom, s1.zoom, 0.06), `${r1.zoom} vs ${s1.zoom}`)
    check('tab click restored timeline 1 scroll', near(r1.scroll, s1.scroll, 2), `${r1.scroll} vs ${s1.scroll}`)

    console.log('\n- 5. agent path: set_active_timeline to 2 and back -')
    const agentTo2 = await call('set_active_timeline', { timelineId: t2id })
    check('MCP set_active_timeline 2', !agentTo2.isError, agentTo2.text.slice(0, 300))
    const a2 = await waitActive(ed, 'Timeline 2')
    check('agent switch restored timeline 2 playhead 120', near(a2.playheadFrame, 120, 0.6), JSON.stringify(a2))
    check('agent switch restored timeline 2 zoom', near(a2.zoom, s2.zoom, 0.06), `${a2.zoom} vs ${s2.zoom}`)
    check('agent switch restored timeline 2 scroll', near(a2.scroll, s2.scroll, 2), `${a2.scroll} vs ${s2.scroll}`)

    const agentTo1 = await call('set_active_timeline', { timelineId: t1id })
    check('MCP set_active_timeline 1', !agentTo1.isError, agentTo1.text.slice(0, 300))
    const a1 = await waitActive(ed, 'Timeline 1')
    check('agent switch restored timeline 1 playhead 30', near(a1.playheadFrame, 30, 0.6), JSON.stringify(a1))
    check('agent switch restored timeline 1 zoom', near(a1.zoom, s1.zoom, 0.06), `${a1.zoom} vs ${s1.zoom}`)
    check('agent switch restored timeline 1 scroll', near(a1.scroll, s1.scroll, 2), `${a1.scroll} vs ${s1.scroll}`)

    console.log('\n- 5b. reload the renderer and re-read the saved view states -')
    try { await ed.eval('location.reload()') } catch { /* the target navigates away */ }
    ed.close()
    await sleep(1200)
    ed = await connectEditor()
    const boot1 = await waitActive(ed, 'Timeline 1')
    check('reload restored timeline 1 playhead 30', near(boot1.playheadFrame, 30, 0.6), JSON.stringify(boot1))
    check('reload restored timeline 1 zoom', near(boot1.zoom, s1.zoom, 0.06), `${boot1.zoom} vs ${s1.zoom}`)
    check('reload restored timeline 1 scroll', near(boot1.scroll, s1.scroll, 2), `${boot1.scroll} vs ${s1.scroll}`)
    await ed.eval(tabClickExpr('Timeline 2'))
    const boot2 = await waitActive(ed, 'Timeline 2')
    check('reload restored timeline 2 playhead 120', near(boot2.playheadFrame, 120, 0.6), JSON.stringify(boot2))
    check('reload restored timeline 2 zoom', near(boot2.zoom, s2.zoom, 0.06), `${boot2.zoom} vs ${s2.zoom}`)
    check('reload restored timeline 2 scroll', near(boot2.scroll, s2.scroll, 2), `${boot2.scroll} vs ${s2.scroll}`)
    // Leave timeline 1 active so the saved file's active id and the final check line up.
    await call('set_active_timeline', { timelineId: t1id })
    await waitActive(ed, 'Timeline 1')

    console.log('\n- 6. save through manage_project close and inspect project.json -')
    await sleep(400) // let the last view-state push land
    const closed = await call('manage_project', { action: 'close', name: projectName })
    check('close scratch project (saves)', !closed.isError, closed.text.slice(0, 400))

    const doc = JSON.parse(fs.readFileSync(path.join(projectPath, 'project.json'), 'utf8'))
    const v1 = doc.viewStates?.[t1id]
    const v2 = doc.viewStates?.[t2id]
    check('project.json has viewStates for both timelines', !!v1 && !!v2, JSON.stringify(doc.viewStates))
    check('saved timeline 1 playheadFrame is 30', v1?.playheadFrame === 30, JSON.stringify(v1))
    check('saved timeline 2 playheadFrame is 120', v2?.playheadFrame === 120, JSON.stringify(v2))
    check('saved timeline 1 zoom matches the UI', near(v1?.zoom, s1.zoom, 0.06), `${v1?.zoom} vs ${s1.zoom}`)
    check('saved timeline 2 zoom matches the UI', near(v2?.zoom, s2.zoom, 0.06), `${v2?.zoom} vs ${s2.zoom}`)
    check('saved timeline 1 scroll matches the UI', near(v1?.scrollX, s1.scroll, 2), `${v1?.scrollX} vs ${s1.scroll}`)
    check('saved timeline 2 scroll matches the UI', near(v2?.scrollX, s2.scroll, 2), `${v2?.scrollX} vs ${s2.scroll}`)
    check('the two playheads are independent', v1?.playheadFrame !== v2?.playheadFrame, JSON.stringify({ v1, v2 }))
    check('the two zoom scales are independent', v1?.zoom !== v2?.zoom, JSON.stringify({ z1: v1?.zoom, z2: v2?.zoom }))
  } finally {
    ed.close()
  }

  console.log('\n- 7. cleanup -')
  fs.rmSync(projectPath, { recursive: true, force: true })
  check('scratch package deleted', !fs.existsSync(projectPath), projectPath)
  const back = await call('manage_project', { action: 'open', name: USER_PROJECT })
  check(`reopen ${USER_PROJECT}`, !back.isError, back.text.slice(0, 400))

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
