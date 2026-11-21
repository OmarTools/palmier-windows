// Repro: why the caption sample overflows — compare AFM (shared measureText) vs the
// browser's real advances for Arial Black at the caption-preview canvas size.
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const ed = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!ed) { console.error('editor tab not found'); process.exit(1) }
const ws = new WebSocket(ed.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }) })
let id = 0
const pend = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id); pend.delete(m.id)
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)
  }
})
const call = (method, params = {}) => new Promise((res, rej) => { const n = ++id; pend.set(n, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: n, method, params })) })
const ev = async (expression) => {
  const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const out = await ev(`(function () {
  var T = window.__palmierText
  if (!T) return 'no hook'
  var style = { text: 'Captions will look like this', font: 'Arial Black', size: 48, bold: false, italic: false, underline: false, strike: false, overline: false }
  // mimic TextStyle fields the metrics read
  var s = {
    fontName: 'Arial Black', fontSize: 48, fontScale: 1, widthScale: 1, heightScale: 1,
    tracking: 0, lineSpacing: 0, fontCase: 'mixed', alignment: 'center',
    isBold: false, isItalic: false, isUnderline: false, isStruckThrough: false, isOverlined: false,
    color: { r: 1, g: 1, b: 1, a: 1 },
    border: { enabled: false, width: 0, color: { r: 1, g: 1, b: 1, a: 1 } },
    shadow: { enabled: false, blur: 0, offsetX: 0, offsetY: 0, color: { r: 0, g: 0, b: 0, a: 1 } },
    background: { enabled: false, color: { r: 0, g: 0, b: 0, a: 1 }, paddingX: 0, paddingY: 0, cornerRadius: 0, offsetX: 0, offsetY: 0, outlineWidth: 0, outlineColor: { r: 0, g: 0, b: 0, a: 1 } },
    blur: 0, opacity: 1
  }
  // canvas px sizes as CaptionPreviewOverlay sees them (video fills the preview: 1080x1920)
  var W = 1080, H = 1920
  var nat = T.natural(style.text, s, W * 0.9, H)
  var m = T.measure(style.text, s, W * 0.9, H)
  // real advance of the whole string in the actual font at the same render size
  var ctx = document.createElement('canvas').getContext('2d')
  var px = m.renderSize
  ctx.font = px + 'px "Arial Black"'
  var realW = ctx.measureText(style.text).width
  // line widths AFM claims vs real
  var afmLineW = m.textWidth
  var out = {
    afm_lines: m.lines.map(function (l) { return l.text }),
    afm_textWidth: Math.round(afmLineW),
    limit: Math.round(W * 0.9),
    renderSize: Math.round(px),
    real_single_line_width: Math.round(realW),
    natural_w: Math.round(nat.width)
  }
  // wrap with real measurement (sanity): how wide is the widest line?
  var words = style.text.split(' ')
  var cur = '', widths = []
  for (var i = 0; i < words.length; i++) {
    var cand = cur ? cur + ' ' + words[i] : words[i]
    var cw = ctx.measureText(cand).width
    if (!cur || cw <= W * 0.9) cur = cand
    else { widths.push(Math.round(ctx.measureText(cur).width)); cur = words[i] }
  }
  widths.push(Math.round(ctx.measureText(cur).width))
  out.real_wrap_widths = widths
  return JSON.stringify(out, null, 1)
})()`)
console.log(out)
ws.close()
