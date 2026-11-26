// Preview chrome probe: verifies the new transport accessories that port
// `PreviewContainerView` — capture-frame button, guides menu + SVG overlay,
// playback-speed menu, and Ctrl+scroll / preset canvas zoom.
//
// Everything is restored to the default view state before exit so the user's
// editor is left exactly as it was (no media captured, menand overlays closed).
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!t) {
  console.error('no page target')
  process.exit(1)
}
const ws = new WebSocket(t.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
let id = 0
const pend = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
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
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (name, pass, detail) => {
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  ' + JSON.stringify(detail) : ''}`)
}

// A previous failed run can leave a popover open; close them so every check starts
// from the same state (and the accessory row only holds its own buttons).
await ev(`(async () => {
  for (let i = 0; i < 3 && document.querySelector('.bar-menu'); i++) {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await new Promise((r) => setTimeout(r, 60))
  }
  return !document.querySelector('.bar-menu')
})()`)

// ---------------------------------------------------------------------------
// 1. accessory row: capture button + guides + speed + zoom + mute
// ---------------------------------------------------------------------------
const bar = await ev(`(() => {
  const acc = document.querySelector('.preview-accessory')
  if (!acc) return { missing: true }
  const btns = [...acc.querySelectorAll('button')].map((b) => ({
    text: b.textContent.trim(),
    title: b.title,
    icon: !!b.querySelector('svg'),
    disabled: b.disabled,
  }))
  return { btns }
})()`)
check('preview accessory row exists', !bar.missing)
const titles = (bar.btns || []).map((b) => b.title)
check('capture button present', titles.includes('Capture Frame to Media'), titles)
check('guides button present', titles.includes('Canvas Guides'))
check('speed button present', titles.includes('Playback Speed'))
check('zoom button present', titles.includes('Canvas Zoom'))
const capture = (bar.btns || []).find((b) => b.title === 'Capture Frame to Media')
check('capture is an icon button', !!capture?.icon)

// ---------------------------------------------------------------------------
// 2. guides menu: sections + checkmarks, then a grid draws SVG lines
// ---------------------------------------------------------------------------
const guidesMenu = await ev(`(async () => {
  const btn = [...document.querySelectorAll('.preview-accessory button')].find((b) => b.title === 'Canvas Guides')
  btn.click()
  await new Promise((r) => setTimeout(r, 60))
  const menu = document.querySelector('.bar-menu[aria-label="Canvas Guides"]')
  if (!menu) return { open: false }
  const sections = [...menu.querySelectorAll('.bar-menu-section')].map((s) => s.textContent.trim())
  const items = [...menu.querySelectorAll('.bar-menu-item')].map((i) => i.textContent.trim())
  const checked = [...menu.querySelectorAll('[aria-checked="true"]')].map((i) => i.textContent.trim())
  return { open: true, sections, items, checked }
})()`)
check('guides menu opens', guidesMenu.open)
check(
  'guides menu has all three sections',
  JSON.stringify(guidesMenu.sections) === JSON.stringify(['Grid', 'Safe Zones', 'Format References']),
  guidesMenu.sections,
)
check('guides menu lists 3 × 3 + title safe', guidesMenu.items?.includes('3 × 3') && guidesMenu.items?.includes('Title Safe'), guidesMenu.items)
// Both the grid and the format group default to "None"; those are the only checks
// until a real guide is enabled.
check(
  'grid + format default to None',
  guidesMenu.checked?.filter((c) => c === '✓None').length === 2 && guidesMenu.checked?.length === 2,
  guidesMenu.checked,
)

const grid = await ev(`(async () => {
  const menu = document.querySelector('.bar-menu[aria-label="Canvas Guides"]')
  const item = [...menu.querySelectorAll('.bar-menu-item')].find((i) => i.textContent.trim() === '3 × 3')
  item.click()
  await new Promise((r) => setTimeout(r, 120))
  const svg = document.querySelector('.canvas-guides')
  const lines = svg ? svg.querySelectorAll('line').length : 0
  const btn = [...document.querySelectorAll('.preview-accessory button')].find((b) => b.title === 'Canvas Guides')
  // menu stays open (SwiftUI Menu closes; ours is a popover) — close it via Escape
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  await new Promise((r) => setTimeout(r, 60))
  return { lines, active: btn.className.includes('active'), stillOpen: !!document.querySelector('.bar-menu[aria-label="Canvas Guides"]') }
})()`)
check('3×3 grid draws 4 logical lines (black + white stroke each)', grid.lines === 8, grid.lines)
check('guides button shows active state', grid.active)
check('Escape closes the menu', !grid.stillOpen)

// title safe ring/cross adds non-line elements
const safe = await ev(`(async () => {
  const btn = [...document.querySelectorAll('.preview-accessory button')].find((b) => b.title === 'Canvas Guides')
  btn.click()
  await new Promise((r) => setTimeout(r, 60))
  const menu = document.querySelector('.bar-menu[aria-label="Canvas Guides"]')
  const item = [...menu.querySelectorAll('.bar-menu-item')].find((i) => i.textContent.trim() === 'Title Safe')
  item.click()
  await new Promise((r) => setTimeout(r, 120))
  const checked = [...menu.querySelectorAll('[aria-checked="true"]')].map((i) => i.textContent.trim())
  const svg = document.querySelector('.canvas-guides')
  const rects = svg ? svg.querySelectorAll('rect,path,line,circle').length : 0
  // reset: Hide Guides
  const hide = [...menu.querySelectorAll('.bar-menu-item')].find((i) => i.textContent.trim() === 'Hide Guides')
  hide.click()
  await new Promise((r) => setTimeout(r, 100))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  await new Promise((r) => setTimeout(r, 60))
  const after = document.querySelector('.canvas-guides')
  const btn2 = [...document.querySelectorAll('.preview-accessory button')].find((b) => b.title === 'Canvas Guides')
  return { checked, shapes: rects, cleared: !after, activeAfter: btn2.className.includes('active') }
})()`)
check('title safe shows checked', safe.checked?.some((c) => c.endsWith('Title Safe')), safe.checked)
check('title safe draws overlay shapes', safe.shapes >= 1, safe.shapes)
check('Hide Guides clears overlay', safe.cleared)
check('Hide Guides clears active state', !safe.activeAfter)

// ---------------------------------------------------------------------------
// 3. playback speed menu: 7 rates, pick 1.5x, then restore 1x
// ---------------------------------------------------------------------------
const speed = await ev(`(async () => {
  const btn = [...document.querySelectorAll('.preview-accessory button')].find((b) => b.title === 'Playback Speed')
  const before = btn.textContent.trim()
  btn.click()
  await new Promise((r) => setTimeout(r, 60))
  const menu = document.querySelector('.bar-menu[aria-label="Playback Speed"]')
  const items = [...menu.querySelectorAll('.bar-menu-item')].map((i) => i.textContent.trim())
  const checked = [...menu.querySelectorAll('[aria-checked="true"]')].map((i) => i.textContent.trim())
  const pick = [...menu.querySelectorAll('.bar-menu-item')].find((i) => i.textContent.trim() === '1.5×')
  pick.click()
  await new Promise((r) => setTimeout(r, 80))
  const after = btn.textContent.trim()
  // restore
  btn.click()
  await new Promise((r) => setTimeout(r, 60))
  const menu2 = document.querySelector('.bar-menu[aria-label="Playback Speed"]')
  const back = [...menu2.querySelectorAll('.bar-menu-item')].find((i) => i.textContent.trim() === '1×')
  back.click()
  await new Promise((r) => setTimeout(r, 80))
  return { before, items, checked, after, restored: btn.textContent.trim() }
})()`)
check('speed menu offers all seven rates', speed.items?.length === 7, speed.items)
check('speed menu checks 1× initially', speed.checked?.some((c) => c.endsWith('1×')), speed.checked)
check('picking 1.5× updates the label', speed.after === '1.5×', speed.after)
check('speed restored to 1×', speed.restored === '1×', speed.restored)

// ---------------------------------------------------------------------------
// 4. zoom menu presets + Ctrl+scroll pointer anchor
// ---------------------------------------------------------------------------
const zoomMenu = await ev(`(async () => {
  const btn = [...document.querySelectorAll('.preview-accessory button')].find((b) => b.title === 'Canvas Zoom')
  const before = btn.textContent.trim()
  btn.click()
  await new Promise((r) => setTimeout(r, 60))
  const menu = document.querySelector('.bar-menu[aria-label="Canvas Zoom"]')
  const items = [...menu.querySelectorAll('.bar-menu-item')].map((i) => i.textContent.trim())
  const pick = [...menu.querySelectorAll('.bar-menu-item')].find((i) => i.textContent.trim() === '50%')
  pick.click()
  await new Promise((r) => setTimeout(r, 120))
  const canvas = document.querySelector('.preview-canvas')
  const t50 = canvas.style.transform
  // back to Fit
  btn.click()
  await new Promise((r) => setTimeout(r, 60))
  const menu2 = document.querySelector('.bar-menu[aria-label="Canvas Zoom"]')
  const fit = [...menu2.querySelectorAll('.bar-menu-item')].find((i) => i.textContent.trim() === 'Fit')
  fit.click()
  await new Promise((r) => setTimeout(r, 100))
  return { before, items, t50, after: btn.textContent.trim(), fitT: canvas.style.transform }
})()`)
check('zoom menu lists presets', zoomMenu.items?.includes('25%') && zoomMenu.items?.includes('200%'), zoomMenu.items)
check('picking 50% applies scale', /scale\(0\.5\)/.test(zoomMenu.t50 || ''), zoomMenu.t50)
check('Fit resets the transform', /scale\(1\)/.test(zoomMenu.fitT || '') && /translate\(0px,\s*0px\)/.test(zoomMenu.fitT || ''), zoomMenu.fitT)

const wheel = await ev(`(async () => {
  const stage = document.querySelector('.preview-stage')
  const canvas = document.querySelector('.preview-canvas')
  const rect = stage.getBoundingClientRect()
  const btn = [...document.querySelectorAll('.preview-accessory button')].find((b) => b.title === 'Canvas Zoom')
  const at = (x, y, deltaY) =>
    stage.dispatchEvent(new WheelEvent('wheel', {
      deltaY, ctrlKey: true, bubbles: true, cancelable: true,
      clientX: rect.left + x, clientY: rect.top + y,
    }))
  // zoom in at a point right of centre → translate should move negative x
  at(rect.width * 0.75, rect.height / 2, -240)
  await new Promise((r) => setTimeout(r, 80))
  const inT = canvas.style.transform
  const inLabel = btn.textContent.trim()
  // a plain wheel must be ignored
  stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true }))
  await new Promise((r) => setTimeout(r, 50))
  const plainT = canvas.style.transform
  // reset with a huge zoom-out: clamps to 0.1× (the original's minZoom) with no offset
  at(rect.width / 2, rect.height / 2, 4000)
  await new Promise((r) => setTimeout(r, 100))
  const outT = canvas.style.transform
  // and back to Fit through the preset menu for a clean final state
  btn.click()
  await new Promise((r) => setTimeout(r, 60))
  const menu = document.querySelector('.bar-menu[aria-label="Canvas Zoom"]')
  ;[...menu.querySelectorAll('.bar-menu-item')].find((i) => i.textContent.trim() === 'Fit').click()
  await new Promise((r) => setTimeout(r, 100))
  return { inT, inLabel, plainT, outT, finalT: canvas.style.transform, finalLabel: btn.textContent.trim() }
})()`)
const inScale = Number((/scale\(([\d.]+)\)/.exec(wheel.inT || '') || [])[1])
check('Ctrl+wheel zooms in', inScale > 1, wheel.inT)
check('zoom label follows the wheel', wheel.inLabel !== 'Fit' && /%$/.test(wheel.inLabel), wheel.inLabel)
check('plain wheel does not zoom', wheel.plainT === wheel.inT, wheel.plainT)
check(
  'zoom clamps at 10% with the offset cleared',
  /scale\(0\.1\)/.test(wheel.outT || '') && /translate\(0px, 0px\)/.test(wheel.outT || ''),
  wheel.outT,
)
check('Fit preset restores 100%', wheel.finalLabel === 'Fit' && /scale\(1\)/.test(wheel.finalT || ''), wheel.finalT)

// ---------------------------------------------------------------------------
// 5. screenshot of the preview area for the record
// ---------------------------------------------------------------------------
const openMenus = await ev(`document.querySelectorAll('.bar-menu').length`)
check('all popovers closed at the end', openMenus === 0, openMenus)
const rect = await ev(`(() => {
  const el = document.querySelector('.preview')
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
})()`)
if (rect) {
  const shot = await call('Page.captureScreenshot', {
    format: 'png',
    clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
  })
  const fs = await import('node:fs')
  fs.writeFileSync('tmp/preview-chrome.png', Buffer.from(shot.data, 'base64'))
  console.log('screenshot: tmp/preview-chrome.png')
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
ws.close()
if (failed.length) process.exit(1)
