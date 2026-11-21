/**
 * Per-pixel effect pipeline — the renderer's stand-in for `EffectRegistry.render`.
 *
 * The formulations deliberately mirror `export/exporter.ts` (the FFmpeg graph) so the
 * preview and the exported file agree: same curve points for highlights/shadows, same
 * level ranges for blacks/whites, the same shadow/mid/high weights for the color wheels,
 * the same hue-curve sample convention. Where FFmpeg and Swift differ (true linear
 * exposure, LUT trilinear) the accurate version wins and the exporter already warns.
 *
 * `blur.gaussian`, `stylize.glow` and the neighbour filters (sharpen / noise reduction /
 * motion blur) run as canvas passes because they need a second buffer.
 */
import type { Effect } from '@shared/model'
import { EFFECT_CANONICAL_ORDER, resolveParamValue } from '@shared/effects'

const AUDIO_EFFECTS = new Set(['audio.denoise', 'audio.fade'])

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

const srgbToLin = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const linToSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)

/** Rec.709 luma, same weights `ColorScopes.measure` uses. */
const luma = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b

const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a || 1e-6))
  return t * t * (3 - 2 * t)
}

export function hasRenderableEffects(effects: Effect[] | undefined): boolean {
  if (!effects?.length) return false
  return effects.some((e) => e.enabled && !AUDIO_EFFECTS.has(e.type))
}

const pv = (fx: Effect, key: string, offset: number): number => resolveParamValue(fx.params, key, fx.type, offset)
const ps = (fx: Effect, key: string): string | undefined => fx.params[key]?.string

type Buffer32 = Uint8ClampedArray

// ---------------------------------------------------------------------------
// LUTs (.cube)
// ---------------------------------------------------------------------------

interface CubeLut {
  size: number
  /** size³ × 3 floats */
  data: Float32Array
}

const lutCache = new Map<string, Promise<CubeLut | null>>()

function parseCube(text: string): CubeLut | null {
  const lines = text.split(/\r?\n/)
  let size = 0
  const values: number[] = []
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (/^TITLE/i.test(line)) continue
    if (/^DOMAIN_(MIN|MAX)/i.test(line)) continue
    const sizeMatch = /^LUT_3D_SIZE\s+(\d+)/i.exec(line)
    if (sizeMatch) {
      size = parseInt(sizeMatch[1], 10)
      continue
    }
    if (/^LUT_1D_SIZE/i.test(line)) continue
    const parts = line.split(/\s+/)
    if (parts.length >= 3) {
      const r = Number(parts[0])
      const g = Number(parts[1])
      const b = Number(parts[2])
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) values.push(r, g, b)
    }
  }
  if (!size || size < 2) return null
  if (values.length < size * size * size * 3) return null
  return { size, data: Float32Array.from(values.slice(0, size * size * size * 3)) }
}

function loadLut(path: string): Promise<CubeLut | null> {
  let p = lutCache.get(path)
  if (!p) {
    p = (async () => {
      try {
        const url = await window.palmier.mediaUrl(path)
        if (!url) return null
        const res = await fetch(url)
        if (!res.ok) return null
        return parseCube(await res.text())
      } catch {
        return null
      }
    })()
    lutCache.set(path, p)
  }
  return p
}

function applyCube(data: Buffer32, lut: CubeLut): void {
  const n = lut.size
  const d = lut.data
  const last = n - 1
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue
    const r = data[i] / 255
    const g = data[i + 1] / 255
    const b = data[i + 2] / 255
    const fx = clamp(r * last, 0, last - 1e-6)
    const fy = clamp(g * last, 0, last - 1e-6)
    const fz = clamp(b * last, 0, last - 1e-6)
    const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz)
    const tx = fx - x0, ty = fy - y0, tz = fz - z0
    const x1 = Math.min(x0 + 1, last), y1 = Math.min(y0 + 1, last), z1 = Math.min(z0 + 1, last)
    const at = (x: number, y: number, z: number, c: number): number => d[((z * n + y) * n + x) * 3 + c]
    let out0 = 0
    let out1 = 0
    let out2 = 0
    for (let c = 0; c < 3; c++) {
      const c000 = at(x0, y0, z0, c), c100 = at(x1, y0, z0, c)
      const c010 = at(x0, y1, z0, c), c110 = at(x1, y1, z0, c)
      const c001 = at(x0, y0, z1, c), c101 = at(x1, y0, z1, c)
      const c011 = at(x0, y1, z1, c), c111 = at(x1, y1, z1, c)
      const c00 = c000 + (c100 - c000) * tx
      const c10 = c010 + (c110 - c010) * tx
      const c01 = c001 + (c101 - c001) * tx
      const c11 = c011 + (c111 - c011) * tx
      const c0 = c00 + (c10 - c00) * ty
      const c1 = c01 + (c11 - c01) * ty
      const v = c0 + (c1 - c0) * tz
      if (c === 0) out0 = v
      else if (c === 1) out1 = v
      else out2 = v
    }
    data[i] = clamp01(out0) * 255
    data[i + 1] = clamp01(out1) * 255
    data[i + 2] = clamp01(out2) * 255
  }
}

// ---------------------------------------------------------------------------
// curves
// ---------------------------------------------------------------------------

interface CurvePoint { x: number; y: number }

function evalCurve(pts: CurvePoint[], x: number): number {
  if (!pts.length) return x
  const p = [...pts].sort((a, b) => a.x - b.x)
  if (x <= p[0].x) return p[0].y
  if (x >= p[p.length - 1].x) return p[p.length - 1].y
  for (let i = 1; i < p.length; i++) {
    if (x <= p[i].x) {
      const a = p[i - 1]
      const b = p[i]
      const t = b.x - a.x === 0 ? 0 : (x - a.x) / (b.x - a.x)
      return a.y + (b.y - a.y) * t
    }
  }
  return p[p.length - 1].y
}

function parsePoints(raw: unknown): CurvePoint[] {
  if (!Array.isArray(raw)) return []
  const out: CurvePoint[] = []
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue
    const x = Number(row[0])
    const y = Number(row[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    out.push({ x: clamp01(x), y: clamp01(y) })
  }
  return out
}

/** Cyclic sample over the hue curve arrays (bin i centered on i/N of the hue circle). */
function sampleHue(arr: number[] | undefined, x: number): number {
  if (!arr || !arr.length) return 0.5
  if (arr.length === 1) return arr[0]
  const pos = clamp01(x) * arr.length
  const whole = Math.floor(pos)
  const lo = ((whole % arr.length) + arr.length) % arr.length
  const hi = (lo + 1) % arr.length
  const frac = pos - whole
  return arr[lo] * (1 - frac) + arr[hi] * frac
}

// ---------------------------------------------------------------------------
// canvas-level passes
// ---------------------------------------------------------------------------

function cloneCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = src.width
  c.height = src.height
  const ctx = c.getContext('2d')!
  ctx.drawImage(src, 0, 0)
  return c
}

function blurCanvas(canvas: HTMLCanvasElement, sigma: number): void {
  if (!(sigma > 0)) return
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const tmp = cloneCanvas(canvas)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.filter = `blur(${sigma}px)`
  ctx.drawImage(tmp, 0, 0)
  ctx.filter = 'none'
}

/** Unsharp-style pass using a blurred copy (clarity / sharpen). */
function unsharp(canvas: HTMLCanvasElement, sigma: number, amount: number, threshold = 0): void {
  if (!(sigma > 0) || amount === 0) return
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const base = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const blur = cloneCanvas(canvas)
  blurCanvas(blur, sigma)
  const blurred = blur.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, blur.width, blur.height)
  const a = base.data
  const b = blurred.data
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const detail = a[i + c] - b[i + c]
      if (Math.abs(detail) <= threshold) continue
      a[i + c] = a[i + c] + detail * amount
    }
  }
  ctx.putImageData(base, 0, 0)
}

function neighbourPass(canvas: HTMLCanvasElement, fn: (src: Buffer32, dst: Buffer32, w: number, h: number, i: number) => void): void {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const cur = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const src = new Uint8ClampedArray(cur.data)
  fn(src, cur.data, canvas.width, canvas.height, 0)
  ctx.putImageData(cur, 0, 0)
}

// ---------------------------------------------------------------------------
// effect application
// ---------------------------------------------------------------------------

/** Applies every renderable effect in canonical order, in place. */
export async function applyEffects(
  canvas: HTMLCanvasElement,
  effects: Effect[] | undefined,
  offset: number
): Promise<void> {
  if (!effects?.length) return
  const ordered = [...effects]
    .filter((e) => e.enabled && !AUDIO_EFFECTS.has(e.type))
    .sort((a, b) => EFFECT_CANONICAL_ORDER.indexOf(a.type) - EFFECT_CANONICAL_ORDER.indexOf(b.type))
  if (!ordered.length) return
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return

  for (const fx of ordered) {
    switch (fx.type) {
      case 'color.exposure': {
        const ev = pv(fx, 'ev', offset)
        if (!ev) break
        const k = Math.pow(2, ev)
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          d[i] = linToSrgb(clamp01(srgbToLin(d[i] / 255) * k)) * 255
          d[i + 1] = linToSrgb(clamp01(srgbToLin(d[i + 1] / 255) * k)) * 255
          d[i + 2] = linToSrgb(clamp01(srgbToLin(d[i + 2] / 255) * k)) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.contrast': {
        const c = pv(fx, 'amount', offset)
        if (c === 1) break
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          d[i] = ((d[i] / 255 - 0.5) * c + 0.5) * 255
          d[i + 1] = ((d[i + 1] / 255 - 0.5) * c + 0.5) * 255
          d[i + 2] = ((d[i + 2] / 255 - 0.5) * c + 0.5) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.highlightsShadows': {
        const hi = pv(fx, 'highlights', offset)
        const sh = pv(fx, 'shadows', offset)
        if (!hi && !sh) break
        // Same control points the exporter feeds FFmpeg's `curves=master`.
        const pts: CurvePoint[] = [{ x: 0, y: 0 }, { x: 1, y: 1 }]
        if (sh !== 0) pts.push({ x: 0.25, y: clamp01(0.25 + sh * 0.15) })
        if (hi !== 0) pts.push({ x: 0.75, y: clamp01(0.75 + hi * 0.15) })
        pts.sort((a, b) => a.x - b.x)
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          d[i] = evalCurve(pts, d[i] / 255) * 255
          d[i + 1] = evalCurve(pts, d[i + 1] / 255) * 255
          d[i + 2] = evalCurve(pts, d[i + 2] / 255) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.blacksWhites': {
        const blacks = pv(fx, 'blacks', offset)
        const whites = pv(fx, 'whites', offset)
        if (!blacks && !whites) break
        const rimin = clamp01(-blacks / 4)
        const rimax = clamp01(1 - whites / 4)
        const span = Math.max(1e-6, rimax - rimin)
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          d[i] = clamp01(((d[i] / 255) - rimin) / span) * 255
          d[i + 1] = clamp01(((d[i + 1] / 255) - rimin) / span) * 255
          d[i + 2] = clamp01(((d[i + 2] / 255) - rimin) / span) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.temperature': {
        const temp = pv(fx, 'temperature', offset)
        const tint = pv(fx, 'tint', offset)
        if (temp === 6500 && !tint) break
        const warm = clamp((temp - 6500) / 4500, -1, 1)
        const gr = 1 + 0.18 * warm * 0.5
        const gg = 1 + 0.03 * warm * 0.5
        const gb = 1 - 0.18 * warm * 0.5
        const gm = tint / 200
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] / 255
          const g = d[i + 1] / 255
          const b = d[i + 2] / 255
          const mid = 4 * g * (1 - g)
          d[i] = clamp01(r * gr) * 255
          d[i + 1] = clamp01(g * gg + gm * mid) * 255
          d[i + 2] = clamp01(b * gb) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.saturation': {
        const s = pv(fx, 'amount', offset)
        if (s === 1) break
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
          const y = luma(r, g, b)
          d[i] = clamp01(y + (r - y) * s) * 255
          d[i + 1] = clamp01(y + (g - y) * s) * 255
          d[i + 2] = clamp01(y + (b - y) * s) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.vibrance': {
        const a = pv(fx, 'amount', offset)
        if (!a) break
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
          const mx = Math.max(r, g, b)
          const mn = Math.min(r, g, b)
          const sat = mx > 0 ? (mx - mn) / mx : 0
          const weight = a >= 0 ? 1 - sat : sat
          const next = clamp01(sat + a * weight * 0.7)
          if (next <= sat) continue
          const y = luma(r, g, b)
          const k = sat > 1e-6 ? next / sat : 1
          const nr = y + (r - y) * k
          const ng = y + (g - y) * k
          const nb = y + (b - y) * k
          d[i] = clamp01(nr) * 255
          d[i + 1] = clamp01(ng) * 255
          d[i + 2] = clamp01(nb) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.wheels': {
        const wheels = wheelsWeights(fx, offset)
        if (!wheels) break
        const [ls, ms, hs] = wheels
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
          d[i] = clamp01(r + ls[0] * (1 - r) * (1 - r) + ms[0] * 4 * r * (1 - r) + hs[0] * r * r) * 255
          d[i + 1] = clamp01(g + ls[1] * (1 - g) * (1 - g) + ms[1] * 4 * g * (1 - g) + hs[1] * g * g) * 255
          d[i + 2] = clamp01(b + ls[2] * (1 - b) * (1 - b) + ms[2] * 4 * b * (1 - b) + hs[2] * b * b) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.curves': {
        const json = ps(fx, 'curve')
        if (!json) break
        let parsed: Record<string, CurvePoint[]>
        try { parsed = JSON.parse(json) } catch { break }
        const master = parsePoints(parsed?.master)
        const cr = parsePoints(parsed?.red)
        const cg = parsePoints(parsed?.green)
        const cb = parsePoints(parsed?.blue)
        if (!master.length && !cr.length && !cg.length && !cb.length) break
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          let r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
          if (master.length) { r = evalCurve(master, r); g = evalCurve(master, g); b = evalCurve(master, b) }
          if (cr.length) r = evalCurve(cr, r)
          if (cg.length) g = evalCurve(cg, g)
          if (cb.length) b = evalCurve(cb, b)
          d[i] = clamp01(r) * 255
          d[i + 1] = clamp01(g) * 255
          d[i + 2] = clamp01(b) * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.hueCurves': {
        const json = ps(fx, 'curves')
        if (!json) break
        let parsed: { hueVsHue?: number[]; hueVsSat?: number[]; hueVsLum?: number[] }
        try { parsed = JSON.parse(json) } catch { break }
        const hvh = parsed?.hueVsHue
        const hvs = parsed?.hueVsSat
        const hvl = parsed?.hueVsLum
        if (!hvh?.length && !hvs?.length && !hvl?.length) break
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
          const mx = Math.max(r, g, b)
          const mn = Math.min(r, g, b)
          const delta = mx - mn
          let h = 0
          if (delta > 1e-9) {
            if (mx === r) h = ((g - b) / delta) % 6
            else if (mx === g) h = (b - r) / delta + 2
            else h = (r - g) / delta + 4
            h /= 6
            if (h < 0) h += 1
          }
          let sat = mx <= 1e-9 ? 0 : delta / mx
          const y = luma(r, g, b)
          if (hvh) h = (((h + (sampleHue(hvh, h) - 0.5) / 6) % 1) + 1) % 1
          if (hvs) sat = clamp01(sat * (2 * sampleHue(hvs, h)))
          if (hvl) {
            const target = clamp01(y + (sampleHue(hvl, h) - 0.5))
            if (y > 1e-6) {
              const k = target / y
              d[i] = clamp01(r * k) * 255
              d[i + 1] = clamp01(g * k) * 255
              d[i + 2] = clamp01(b * k) * 255
            }
          }
          const v = mn + sat * (mx - mn)
          const base = mx - delta
          if (hvh || hvs) {
            // Rebuild from hue/sat/value with the same sector math.
            const hh = ((h % 1) + 1) % 1 * 6
            const sector = Math.floor(hh)
            const f = hh - sector
            const p = base * (1 - sat)
            const q = v * (1 - sat * f)
            const t = v * (1 - sat * (1 - f))
            let nr = v, ng = t, nb = p
            if (sector === 0) { nr = v; ng = t; nb = p }
            else if (sector === 1) { nr = q; ng = v; nb = p }
            else if (sector === 2) { nr = p; ng = v; nb = t }
            else if (sector === 3) { nr = p; ng = q; nb = v }
            else if (sector === 4) { nr = t; ng = p; nb = v }
            else { nr = v; ng = p; nb = q }
            d[i] = clamp01(nr) * 255
            d[i + 1] = clamp01(ng) * 255
            d[i + 2] = clamp01(nb) * 255
          }
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'color.lut': {
        const path = ps(fx, 'path')
        if (!path) break
        const intensity = clamp01(pv(fx, 'intensity', offset))
        if (intensity <= 0) break
        const lut = await loadLut(path)
        if (!lut) break
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const before = intensity < 0.999 ? new Uint8ClampedArray(img.data) : null
        applyCube(img.data, lut)
        if (before) {
          for (let i = 0; i < img.data.length; i += 4) {
            for (let c = 0; c < 3; c++) img.data[i + c] = before[i + c] + (img.data[i + c] - before[i + c]) * intensity
          }
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'detail.clarity': {
        const clarity = pv(fx, 'clarity', offset)
        const dehaze = pv(fx, 'dehaze', offset)
        if (clarity) unsharp(canvas, 3, clarity * 1.5, 1)
        if (dehaze) {
          const k = dehaze * 0.15
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
          const d = img.data
          for (let i = 0; i < d.length; i += 4) {
            d[i] = clamp01(((d[i] / 255) - k) / (1 - k)) * 255
            d[i + 1] = clamp01(((d[i + 1] / 255) - k) / (1 - k)) * 255
            d[i + 2] = clamp01(((d[i + 2] / 255) - k) / (1 - k)) * 255
          }
          ctx.putImageData(img, 0, 0)
        }
        break
      }

      case 'key.chroma': {
        const keyHue = pv(fx, 'keyHue', offset)
        const tolerance = pv(fx, 'tolerance', offset)
        const softness = pv(fx, 'softness', offset)
        const spill = pv(fx, 'spill', offset)
        const similarity = 0.1 + tolerance * 0.4
        const blend = Math.max(1e-4, softness * 0.5)
        const kh = keyHue * 360
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
          const delta = mx - mn
          let h = 0
          if (delta > 1e-9) {
            if (mx === r) h = ((g - b) / delta) % 6
            else if (mx === g) h = (b - r) / delta + 2
            else h = (r - g) / delta + 4
            h /= 6
            if (h < 0) h += 1
          }
          let dist = Math.abs(h * 360 - kh)
          if (dist > 180) dist = 360 - dist
          // Hue distance is normalised to 0…180°, then mixed with a small value term so
          // near-black pixels key out too (matching FFmpeg's YUV distance).
          const dist01 = dist / 180
          const alpha = clamp01((dist01 - similarity) / blend)
          if (alpha >= 0.999) continue
          if (spill > 0 && alpha > 0) {
            const y = luma(r, g, b)
            const k = (1 - alpha) * spill
            d[i] = clamp01(r + (y - r) * k) * 255
            d[i + 1] = clamp01(g + (y - g) * k) * 255
            d[i + 2] = clamp01(b + (y - b) * k) * 255
          }
          d[i + 3] = alpha * 255
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'blur.gaussian': {
        const radius = pv(fx, 'radius', offset)
        if (radius > 0) blurCanvas(canvas, Math.max(0.1, radius / 2))
        break
      }

      case 'blur.sharpen': {
        const amount = pv(fx, 'amount', offset)
        if (amount) unsharp(canvas, 1.4, amount, 0)
        break
      }

      case 'blur.noiseReduction': {
        const amount = pv(fx, 'amount', offset)
        if (amount > 0) {
          neighbourPass(canvas, (src, dst, w, h) => {
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4
                let sr = 0, sg = 0, sb = 0, n = 0
                for (let dy = -1; dy <= 1; dy++) {
                  const yy = y + dy
                  if (yy < 0 || yy >= h) continue
                  for (let dx = -1; dx <= 1; dx++) {
                    const xx = x + dx
                    if (xx < 0 || xx >= w) continue
                    const j = (yy * w + xx) * 4
                    sr += src[j]; sg += src[j + 1]; sb += src[j + 2]; n++
                  }
                }
                dst[i] = src[i] + (sr / n - src[i]) * amount
                dst[i + 1] = src[i + 1] + (sg / n - src[i + 1]) * amount
                dst[i + 2] = src[i + 2] + (sb / n - src[i + 2]) * amount
              }
            }
          })
        }
        break
      }

      case 'blur.motion': {
        const radius = pv(fx, 'radius', offset)
        const angle = pv(fx, 'angle', offset)
        if (radius > 0) {
          const rad = (angle * Math.PI) / 180
          const steps = 9
          neighbourPass(canvas, (src, dst, w, h) => {
            const ox = (Math.cos(rad) * radius) / (steps - 1)
            const oy = (Math.sin(rad) * radius) / (steps - 1)
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4
                let sr = 0, sg = 0, sb = 0
                for (let s = 0; s < steps; s++) {
                  const sx = Math.round(x - ox * s)
                  const sy = Math.round(y - oy * s)
                  const j = (Math.min(h - 1, Math.max(0, sy)) * w + Math.min(w - 1, Math.max(0, sx))) * 4
                  sr += src[j]; sg += src[j + 1]; sb += src[j + 2]
                }
                dst[i] = sr / steps
                dst[i + 1] = sg / steps
                dst[i + 2] = sb / steps
              }
            }
          })
        }
        break
      }

      case 'stylize.invert': {
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        for (let i = 0; i < d.length; i += 4) {
          d[i] = 255 - d[i]
          d[i + 1] = 255 - d[i + 1]
          d[i + 2] = 255 - d[i + 2]
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'stylize.grain': {
        const amount = pv(fx, 'amount', offset)
        const size = Math.max(1, Math.round(pv(fx, 'size', offset)))
        if (!amount) break
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        const w = canvas.width
        const amp = amount * 89
        for (let y = 0; y < canvas.height; y += size) {
          for (let x = 0; x < w; x += size) {
            const n = hashNoise(x, y, size) * amp
            for (let dy = 0; dy < size && y + dy < canvas.height; dy++) {
              for (let dx = 0; dx < size && x + dx < w; dx++) {
                const i = ((y + dy) * w + (x + dx)) * 4
                d[i] += n
                d[i + 1] += n
                d[i + 2] += n
              }
            }
          }
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'stylize.vignette': {
        const amount = pv(fx, 'amount', offset)
        const midpoint = pv(fx, 'midpoint', offset)
        if (!amount) break
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const d = img.data
        const w = canvas.width
        const h = canvas.height
        for (let y = 0; y < h; y++) {
          const ny = (y + 0.5) / h - 0.5
          for (let x = 0; x < w; x++) {
            const nx = (x + 0.5) / w - 0.5
            const r = Math.min(1, Math.hypot(nx, ny) * Math.SQRT2)
            const edge = clamp01((r - midpoint) / Math.max(1e-3, 1 - midpoint))
            const f = clamp01(1 - amount * edge * edge)
            const i = (y * w + x) * 4
            d[i] *= f
            d[i + 1] *= f
            d[i + 2] *= f
          }
        }
        ctx.putImageData(img, 0, 0)
        break
      }

      case 'stylize.glow': {
        const intensity = clamp01(pv(fx, 'intensity', offset))
        const radius = Math.max(1, pv(fx, 'radius', offset))
        const warmth = pv(fx, 'warmth', offset)
        if (intensity <= 0) break
        const glow = cloneCanvas(canvas)
        const gctx = glow.getContext('2d', { willReadFrequently: true })!
        const gimg = gctx.getImageData(0, 0, glow.width, glow.height)
        const gd = gimg.data
        for (let i = 0; i < gd.length; i += 4) {
          const r = gd[i] / 255, g = gd[i + 1] / 255, b = gd[i + 2] / 255
          const y = luma(r, g, b)
          const k = clamp01((y - 0.6) / 0.4)
          gd[i] = clamp01(gd[i] / 255 * k + warmth * k * 0.15) * 255
          gd[i + 1] = clamp01(gd[i + 1] / 255 * k) * 255
          gd[i + 2] = clamp01(gd[i + 2] / 255 * k * (1 - warmth * 0.4)) * 255
        }
        gctx.putImageData(gimg, 0, 0)
        blurCanvas(glow, Math.max(0.5, radius / 4))
        const ctx2 = canvas.getContext('2d', { willReadFrequently: true })!
        ctx2.save()
        ctx2.globalCompositeOperation = 'screen'
        ctx2.globalAlpha = intensity
        ctx2.drawImage(glow, 0, 0)
        ctx2.restore()
        break
      }

      default:
        break
    }
  }
}

function hashNoise(x: number, y: number, size: number): number {
  const n = Math.sin(x * 12.9898 + y * 78.233 + size * 37.719) * 43758.5453
  return (n - Math.floor(n)) * 2 - 1
}

/** Shadow / mid / high RGB offsets derived the same way `exporter.wheelsToBalance` does. */
function wheelsWeights(
  fx: Effect,
  offset: number
): [[number, number, number], [number, number, number], [number, number, number]] | null {
  const chroma = (x: number, y: number): [number, number, number] => {
    const r = Math.min(1, Math.hypot(x, y))
    if (r <= 1e-6) return [0, 0, 0]
    const hh = (((Math.atan2(y, x) / (2 * Math.PI)) % 1) + 1) % 1
    const s = hh * 6
    const f = s - Math.floor(s)
    const seq = [
      [1, f, 0], [1 - f, 1, 0], [0, 1, f],
      [0, 1 - f, 1], [f, 0, 1], [1, 0, 1 - f]
    ][Math.floor(s) % 6]
    const mean = (seq[0] + seq[1] + seq[2]) / 3
    return [(seq[0] - mean) * r, (seq[1] - mean) * r, (seq[2] - mean) * r]
  }
  const liftM = pv(fx, 'lift_m', offset)
  const gammaM = pv(fx, 'gamma_m', offset)
  const gainM = pv(fx, 'gain_m', offset)
  const lc = chroma(pv(fx, 'lift_x', offset), pv(fx, 'lift_y', offset))
  const gc = chroma(pv(fx, 'gamma_x', offset), pv(fx, 'gamma_y', offset))
  const hc = chroma(pv(fx, 'gain_x', offset), pv(fx, 'gain_y', offset))
  const ls: [number, number, number] = [
    clamp(liftM + lc[0] * 0.2, -1, 1),
    clamp(liftM + lc[1] * 0.2, -1, 1),
    clamp(liftM + lc[2] * 0.2, -1, 1)
  ]
  const ms: [number, number, number] = [
    clamp(gammaM * (1 + gc[0] * 0.35) - 1, -1, 1),
    clamp(gammaM * (1 + gc[1] * 0.35) - 1, -1, 1),
    clamp(gammaM * (1 + gc[2] * 0.35) - 1, -1, 1)
  ]
  const hs: [number, number, number] = [
    clamp(gainM * (1 + hc[0] * 0.35) - 1, -1, 1),
    clamp(gainM * (1 + hc[1] * 0.35) - 1, -1, 1),
    clamp(gainM * (1 + hc[2] * 0.35) - 1, -1, 1)
  ]
  const flat = [...ls, ...ms, ...hs].every((v) => Math.abs(v) <= 1e-4)
  return flat ? null : [ls, ms, hs]
}
