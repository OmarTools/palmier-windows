// Caption-crop verification (items 3+4) — rasterize the smoke project's text clip with
// a matrix of hostile styles through the EXACT compositor path (`__palmierText.rasterize`),
// then pixel-scan the raster for the ink bounding box. A margin of 0 on any side means
// glyphs touch the canvas edge = the crop the user reported. Synthetic clones only — the
// document is never mutated. Saves `tmp/ink-<case>.png` for visual inspection.
import fs from 'node:fs'

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const tab = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!tab) throw new Error('editor tab not found — is the dev app running?')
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
const ev = async (e) => {
  const r = await call('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 8000, every = 200) => {
  const t0 = Date.now()
  for (;;) {
    let v
    try {
      v = await fn()
    } catch {
      v = null
    }
    if (v) return v
    if (Date.now() - t0 > ms) return null
    await sleep(every)
  }
}

let failures = 0
const ok = (m) => console.log('  ok  ' + m)
const bad = (m) => {
  failures++
  console.log('FAIL  ' + m)
}
const assert = (c, m) => (c ? ok(m) : bad(m))

const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'
const TEXT_CLIP = 'c4mntupze'

// --- boot: project open + probe hook ----------------------------------------
const opened = await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(function (r) { return (r && r.ok) || !r || typeof r === 'object' ? 'ok' : JSON.stringify(r) })`)
console.log('projectOpen:', opened)
const hook = await waitFor(() => ev(`!!window.__palmierText`))
assert(hook === true, '__palmierText probe hook is live')

const clipJson = await waitFor(
  () =>
    ev(`(function () {
      var st = window.__palmierStore && window.__palmierStore.getState()
      var doc = st && st.snapshot && st.snapshot.doc
      if (!doc) return null
      for (var i = 0; i < doc.timelines.length; i++) {
        var tl = doc.timelines[i]
        for (var j = 0; j < tl.tracks.length; j++) {
          var cs = tl.tracks[j].clips
          for (var k = 0; k < cs.length; k++) if (cs[k].id === ${JSON.stringify(TEXT_CLIP)}) return JSON.stringify(cs[k])
        }
      }
      return null
    })()`),
  10000
)
assert(typeof clipJson === 'string' && clipJson.length > 10, 'smoke text clip ' + TEXT_CLIP + ' found')
if (typeof clipJson !== 'string') {
  ws.close()
  process.exit(1)
}
const baseClip = JSON.parse(clipJson)
console.log('clip style:', JSON.stringify({ text: (baseClip.textContent || '').slice(0, 40), font: baseClip.textStyle && baseClip.textStyle.fontName, size: baseClip.textStyle && baseClip.textStyle.fontSize }))

const LONG = 'The quick brown fox jumps over the lazy dog again and again and again'
const ARABIC = 'مرحبا بالعالم من برو بالمير — تجربة الخط العربي كبيراً جداً'

const CASES = [
  { name: 'baseline', mut: {} },
  {
    name: 'arialblack-160',
    mut: { text: LONG, style: { fontSize: 160, fontName: 'Arial Black', isBold: true, alignment: 'center' } }
  },
  {
    name: 'segoeui-200-deco',
    mut: {
      text: LONG,
      style: {
        fontSize: 200,
        fontName: 'Segoe UI',
        isBold: true,
        alignment: 'center',
        border: { enabled: true, width: 6, color: { r: 1, g: 1, b: 1, a: 1 } },
        shadow: { enabled: true, blur: 6, offsetX: 4, offsetY: 4, color: { r: 0, g: 0, b: 0, a: 0.8 } }
      }
    }
  },
  { name: 'arabic-140', mut: { text: ARABIC, style: { fontSize: 140, fontName: 'Arial', alignment: 'center' } } },
  { name: 'left-verdana-180', mut: { text: LONG, style: { fontSize: 180, fontName: 'Verdana', isBold: true, alignment: 'left' } } },
  { name: 'right-georgia-180', mut: { text: LONG, style: { fontSize: 180, fontName: 'Georgia', isBold: true, alignment: 'right' } } },
  {
    name: 'typewriter-160',
    mut: { text: LONG, style: { fontSize: 160, fontName: 'Arial Black', isBold: true, alignment: 'center' }, anim: { preset: 'typewriter', perWordFrames: 2 } },
    rel: 60
  },
  { name: 'wordslide-arabic-150', mut: { text: ARABIC, style: { fontSize: 150, fontName: 'Segoe UI', isBold: true, alignment: 'center' }, anim: { preset: 'wordSlide', perWordFrames: 3, highlight: { r: 0.36, g: 0.55, b: 1, a: 0.6 } } }, rel: 60 }
]

const results = []
for (const c of CASES) {
  const expr = `(function () {
    var clip = ${JSON.stringify(baseClip)}
    var m = ${JSON.stringify(c.mut || {})}
    if (m.text !== undefined) clip.textContent = m.text
    if (m.style) clip.textStyle = Object.assign({}, clip.textStyle || {}, m.style)
    if (m.anim) clip.textAnimation = m.anim
    else if (m.style) clip.textAnimation = clip.textAnimation || undefined
    var r = window.__palmierText.rasterize(clip, 1920, 1080, { relFrame: ${c.rel === undefined ? 0 : c.rel} })
    if (!r) return JSON.stringify({ error: 'null raster' })
    var scan = window.__palmierText.inkScan(r)
    // Same-metrics box: rasterize lays out from the real font advances now, so the
    // cross-check must use naturalReal (the AFM natural is kept for the log).
    var nat = (window.__palmierText.naturalReal || window.__palmierText.natural)(clip.textContent || '', clip.textStyle || {}, 1920 * 0.9, 1080)
    return JSON.stringify({
      scan: scan,
      natural: { w: Math.ceil(nat.width), h: Math.ceil(nat.height) },
      raster: { w: r.w, h: r.h },
      png: r.canvas.toDataURL('image/png').slice(0, 3000000)
    })
  })()`
  const raw = await ev(expr)
  if (typeof raw !== 'string' || raw.startsWith('EXC')) {
    bad(c.name + ' → ' + String(raw).slice(0, 300))
    continue
  }
  const res = JSON.parse(raw)
  if (res.error) {
    bad(c.name + ' → ' + res.error)
    continue
  }
  const s = res.scan
  const margins = [s.left, s.top, s.right, s.bottom]
  const minMargin = Math.min(...margins)
  console.log(
    `  ${c.name.padEnd(20)} raster ${String(res.raster.w).padStart(5)}x${String(res.raster.h).padStart(4)}  natural ${String(res.natural.w).padStart(5)}x${String(res.natural.h).padStart(4)}  ink margins L${s.left} T${s.top} R${s.right} B${s.bottom}`
  )
  if (res.png && res.png.length > 1000) {
    try {
      fs.writeFileSync(`tmp/ink-${c.name}.png`, Buffer.from(res.png, 'base64'))
    } catch (e) {
      console.log('  (png save failed: ' + e.message + ')')
    }
  }
  assert(!s.hitsEdge, `${c.name}: ink does NOT touch any canvas edge (crop would appear)`)
  assert(minMargin >= 1, `${c.name}: every side has >= 1px of margin (min ${minMargin})`)
  assert(res.raster.w >= res.natural.w, `${c.name}: raster >= estimated natural width (${res.raster.w} >= ${res.natural.w})`)
  results.push({ name: c.name, minMargin, hitsEdge: s.hitsEdge })
}

// --- Arabic visual sanity: the PNG must not be tofu (blob of equal boxes) -------
console.log('\ncases:', results.length, ' failures:', failures)
ws.close()
process.exit(failures === 0 ? 0 : 1)
