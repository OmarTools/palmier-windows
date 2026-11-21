/**
 * Generates the motion-graphic assets for the Arabic AI explainer.
 *
 * Outputs (into ./generated):
 *   backdrop.png  1080x1920 opaque gradient studio backdrop
 *   card-mask.png 1080x1920 the same backdrop with a rounded-rect hole punched
 *                 where the video card sits, plus an outer glow ring around it.
 *                 Placed ABOVE the video, this rounds the card's corners in the
 *                 FFmpeg exporter too (which ignores clip edgeRounding).
 *
 *   node scripts/gen-assets.js
 */
const zlib = require('zlib')
const fs = require('fs')

// ---------------- PNG encoder ----------------
const crcTable = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0 }
  return t
})()
const crc32 = (b) => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0 }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const t = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}
function writePng(path, w, h, rgba) {
  const stride = w * 4
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) { raw[y * (stride + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1) }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ])
  fs.writeFileSync(path, png)
  return png.length
}

// ---------------- math ----------------
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v)
const lerp = (a, b, t) => a + (b - a) * t
const smoothstep = (t) => { t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t) }
const mix = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]
function screenInto(px, i, c, amt) {
  if (amt <= 0) return
  px[i]     = clamp(255 - (255 - px[i])     * (255 - c[0] * amt) / 255)
  px[i + 1] = clamp(255 - (255 - px[i + 1]) * (255 - c[1] * amt) / 255)
  px[i + 2] = clamp(255 - (255 - px[i + 2]) * (255 - c[2] * amt) / 255)
}
// signed distance to a rounded rectangle (negative = inside)
function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - (hw - r)
  const qy = Math.abs(y - cy) - (hh - r)
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}
let seed = 20261011
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }

// ---------------- canvas + card geometry ----------------
const W = 1080, H = 1920
const CARD_W = 624, CARD_H = 1360, RADIUS = 44, GLOW = 62
const CARD_CX = W / 2, CARD_CY = 935          // card centre in canvas px

// ---------------- backdrop ----------------
const px = new Uint8Array(W * H * 3)
const stops = [[0.00, hex('#060A20')], [0.30, hex('#141048')], [0.62, hex('#291063')], [1.00, hex('#3A1170')]]
for (let y = 0; y < H; y++) {
  const ty = y / (H - 1)
  let a = stops[0], b = stops[stops.length - 1]
  for (let s = 0; s < stops.length - 1; s++) if (ty >= stops[s][0] && ty <= stops[s + 1][0]) { a = stops[s]; b = stops[s + 1]; break }
  const col = mix(a[1], b[1], smoothstep((ty - a[0]) / Math.max(1e-6, b[0] - a[0])))
  for (let x = 0; x < W; x++) {
    const drift = (x / W - 0.5) * 16
    const i = (y * W + x) * 3
    px[i] = clamp(col[0] + drift); px[i + 1] = clamp(col[1] + drift * 0.55); px[i + 2] = clamp(col[2] + drift * 0.25)
  }
}
const glows = [
  { cx: 0.50, cy: 0.26, r: 1.05, c: hex('#4F46E5'), s: 0.60 },
  { cx: 0.92, cy: 0.78, r: 0.78, c: hex('#A855F7'), s: 0.42 },
  { cx: 0.05, cy: 0.64, r: 0.56, c: hex('#06B6D4'), s: 0.26 },
  { cx: 0.87, cy: 0.07, r: 0.42, c: hex('#EC4899'), s: 0.17 },
]
for (const g of glows) {
  const cx = g.cx * W, cy = g.cy * H, rp = g.r * W
  for (let y = Math.max(0, Math.floor(cy - rp)); y <= Math.min(H - 1, Math.ceil(cy + rp)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rp)); x <= Math.min(W - 1, Math.ceil(cx + rp)); x++) {
      const d = Math.hypot(x - cx, y - cy) / rp
      if (d >= 1) continue
      screenInto(px, (y * W + x) * 3, g.c, (1 - d) ** 2 * g.s)
    }
  }
}
const blobs = [
  { x: 0.14, y: 0.16, r: 0.20, c: hex('#60A5FA'), s: 0.16 },
  { x: 0.86, y: 0.36, r: 0.15, c: hex('#C084FC'), s: 0.14 },
  { x: 0.10, y: 0.88, r: 0.22, c: hex('#818CF8'), s: 0.13 },
  { x: 0.92, y: 0.94, r: 0.17, c: hex('#F472B6'), s: 0.11 },
  { x: 0.78, y: 0.13, r: 0.11, c: hex('#22D3EE'), s: 0.10 },
]
for (const b of blobs) {
  const cx = b.x * W, cy = b.y * H, rp = b.r * W
  for (let y = Math.max(0, Math.floor(cy - rp)); y <= Math.min(H - 1, Math.ceil(cy + rp)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rp)); x <= Math.min(W - 1, Math.ceil(cx + rp)); x++) {
      const d = Math.hypot(x - cx, y - cy) / rp
      if (d >= 1) continue
      screenInto(px, (y * W + x) * 3, b.c, smoothstep(1 - d) * b.s)
    }
  }
}
// dotted grid texture, kept to the bands the card does not cover
for (let y = 40; y < H * 0.13; y += 42) for (let x = 30; x < W; x += 42) screenInto(px, (y * W + x) * 3, hex('#93C5FD'), 0.12)
for (let y = Math.floor(H * 0.86); y < H - 30; y += 42) for (let x = 30; x < W; x += 42) screenInto(px, (y * W + x) * 3, hex('#C4B5FD'), 0.10)

// scrims + vignette
for (let y = 0; y < H; y++) {
  const ty = y / (H - 1)
  let dim = 1
  if (ty < 0.20) dim *= lerp(0.58, 1, smoothstep(ty / 0.20))
  if (ty > 0.80) dim *= lerp(1, 0.52, smoothstep((ty - 0.80) / 0.20))
  for (let x = 0; x < W; x++) {
    const nx = (x / W - 0.5) * 2, ny = (ty - 0.5) * 2
    const k = dim * (1 - 0.36 * smoothstep(Math.hypot(nx * 0.82, ny) ** 2.2))
    const i = (y * W + x) * 3
    px[i] = clamp(px[i] * k); px[i + 1] = clamp(px[i + 1] * k); px[i + 2] = clamp(px[i + 2] * k)
  }
}

const OUT = 'C:/Users/aottw/Documents/Default Project/palmier-windows/generated'
fs.mkdirSync(OUT, { recursive: true })

// ---------------- plain backdrop ----------------
const plain = new Uint8Array(W * H * 4)
for (let i = 0, j = 0, n = W * H; i < n; i++, j += 4) {
  const d = (rnd() - 0.5) * 3.4
  plain[j] = clamp(px[i * 3] + d); plain[j + 1] = clamp(px[i * 3 + 1] + d); plain[j + 2] = clamp(px[i * 3 + 2] + d); plain[j + 3] = 255
}
console.log('backdrop.png', (writePng(`${OUT}/backdrop.png`, W, H, plain) / 1024).toFixed(0) + ' KB')

// ---------------- card mask ----------------
// Same backdrop, but transparent inside the card's rounded rect, with a glow
// ring hugging the outside of that rect. Sits above the video so the card
// reads as a rounded, glowing panel even in the FFmpeg export.
const mask = new Uint8Array(W * H * 4)
const hw = CARD_W / 2, hh = CARD_H / 2
const borderC = hex('#7DD3FC'), glowC = hex('#6366F1')
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const d = sdRoundRect(x, y, CARD_CX, CARD_CY, hw, hh, RADIUS)
    const i = y * W + x, j = i * 4
    const n = (rnd() - 0.5) * 3.4
    mask[j] = clamp(px[i * 3] + n); mask[j + 1] = clamp(px[i * 3 + 1] + n); mask[j + 2] = clamp(px[i * 3 + 2] + n)
    if (d < -2) {
      mask[j + 3] = 0                                   // hole — the video shows through
    } else if (d < 2) {
      mask[j + 3] = clamp(((d + 2) / 4) * 255)          // 4px feathered hole edge
    } else {
      mask[j + 3] = 255
      if (d < GLOW) {
        const f = (1 - d / GLOW) ** 2
        screenInto(mask, j, mix(glowC, borderC, f), f * 0.95)
      }
      if (d < 9) {                                       // crisp accent ring
        const t = 1 - d / 9
        screenInto(mask, j, borderC, t * t * 0.9)
      }
    }
  }
}
console.log('card-mask.png', (writePng(`${OUT}/card-mask.png`, W, H, mask) / 1024).toFixed(0) + ' KB')

// geometry echo for the build step
console.log(JSON.stringify({
  canvas: [W, H], card: { w: CARD_W, h: CARD_H, cx: CARD_CX, cy: CARD_CY, r: RADIUS },
  normalized: { width: +(CARD_W / W).toFixed(5), height: +(CARD_H / H).toFixed(5), centerX: +(CARD_CX / W).toFixed(5), centerY: +(CARD_CY / H).toFixed(5) }
}, null, 2))
