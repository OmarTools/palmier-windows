/**
 * Projective X/Y tilt — the port of `TextTiltGeometry.swift`.
 *
 * The original does not squash a tilted text layer by `cos(tilt)`. It projects the
 * layer's four corners through a pinhole camera (focal length derived from the canvas
 * and the transform) and warps the raster through `CIPerspectiveTransform`, so a
 * rotated plane converges like a real surface. The same corners feed the selection
 * overlay, the hit test and the exporter here; `warpRGBA` is the renderer-side
 * homography sampler that turns them into pixels.
 *
 * All coordinates are top-left canvas pixels, exactly like the Swift source.
 */
import type { Transform } from './model'

export interface Point {
  x: number
  y: number
}

export interface TiltRect {
  x: number
  y: number
  w: number
  h: number
}

export interface TiltQuad {
  topLeft: Point
  topRight: Point
  bottomRight: Point
  bottomLeft: Point
}

/** `Transform.hasTiltRotation`. */
export function hasTilt(t: Transform): boolean {
  return t.rotationX !== 0 || t.rotationY !== 0
}

export function quadPoints(q: TiltQuad): [Point, Point, Point, Point] {
  return [q.topLeft, q.topRight, q.bottomRight, q.bottomLeft]
}

const sinCos = (degrees: number): { sin: number; cos: number } => {
  const rad = (degrees * Math.PI) / 180
  return { sin: Math.sin(rad), cos: Math.cos(rad) }
}

/**
 * `TextTiltGeometry.corners(of:around:transform:canvasSize:)` — exact port, including
 * the rect-independent focal length that keeps every surface on one projection.
 */
export function textTiltCorners(
  rect: TiltRect,
  pivot: Point,
  transform: Transform,
  canvasWidth: number,
  canvasHeight: number
): TiltQuad {
  const plain: TiltQuad = {
    topLeft: { x: rect.x, y: rect.y },
    topRight: { x: rect.x + rect.w, y: rect.y },
    bottomRight: { x: rect.x + rect.w, y: rect.y + rect.h },
    bottomLeft: { x: rect.x, y: rect.y + rect.h }
  }
  const canvasExtent = Math.max(canvasWidth, canvasHeight)
  if (!Number.isFinite(canvasExtent) || canvasExtent <= 0) return plain

  const { sin: sinX, cos: cosX } = sinCos(transform.rotationX)
  const { sin: sinY, cos: cosY } = sinCos(transform.rotationY)
  const { sin: sinZ, cos: cosZ } = sinCos(transform.rotation)

  const maxHalfWidth = Math.max(
    Math.abs(transform.width) * canvasWidth / 2,
    Math.abs(pivot.x),
    Math.abs(canvasWidth - pivot.x)
  )
  const maxHalfHeight = Math.max(
    Math.abs(transform.height) * canvasHeight / 2,
    Math.abs(pivot.y),
    Math.abs(canvasHeight - pivot.y)
  )
  const maxDepth = maxHalfWidth * Math.abs(sinY) + maxHalfHeight * Math.abs(sinX * cosY)
  const focalLength = Math.max(canvasExtent * 2, maxDepth + canvasExtent / 4)

  const project = (point: Point): Point => {
    const x = point.x - pivot.x
    const y = -(point.y - pivot.y)
    const tiltedX = x * cosY + y * sinX * sinY
    const tiltedY = y * cosX
    const depth = -x * sinY + y * sinX * cosY
    const scale = focalLength / (focalLength + depth)
    const projectedX = tiltedX * scale
    const projectedY = -tiltedY * scale
    return {
      x: pivot.x + projectedX * cosZ - projectedY * sinZ,
      y: pivot.y + projectedX * sinZ + projectedY * cosZ
    }
  }

  return {
    topLeft: project(plain.topLeft),
    topRight: project(plain.topRight),
    bottomRight: project(plain.bottomRight),
    bottomLeft: project(plain.bottomLeft)
  }
}

/**
 * `TextTiltCorners.contains(_:)` — even-odd-free convex test that also accepts points
 * on an edge. The corners of a projected rectangle stay convex for the tilt range the
 * UI allows, which is what the Swift code relies on too.
 */
export function quadContains(quad: TiltQuad, point: Point): boolean {
  const pts = quadPoints(quad)
  let hasPositive = false
  let hasNegative = false
  for (let i = 0; i < pts.length; i++) {
    const start = pts[i]
    const end = pts[(i + 1) % pts.length]
    const cross = (end.x - start.x) * (point.y - start.y) - (end.y - start.y) * (point.x - start.x)
    hasPositive = hasPositive || cross > 0
    hasNegative = hasNegative || cross < 0
  }
  return !(hasPositive && hasNegative)
}

export function quadBounds(quad: TiltQuad): TiltRect {
  const pts = quadPoints(quad)
  const minX = Math.min(...pts.map((p) => p.x))
  const maxX = Math.max(...pts.map((p) => p.x))
  const minY = Math.min(...pts.map((p) => p.y))
  const maxY = Math.max(...pts.map((p) => p.y))
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

/** Row-major 3x3. */
export type Mat3 = [number, number, number, number, number, number, number, number, number]

/**
 * The projective map from the unit square `(u,v)` to a quad, with
 * `(0,0)→topLeft`, `(1,0)→topRight`, `(1,1)→bottomRight`, `(0,1)→bottomLeft`
 * (Heckbert's square-to-quad). Degenerate quads fall back to their affine part.
 */
export function unitSquareToQuad(quad: TiltQuad): Mat3 {
  const p0 = quad.topLeft
  const p1 = quad.topRight
  const p2 = quad.bottomRight
  const p3 = quad.bottomLeft
  const dx1 = p1.x - p2.x
  const dx2 = p3.x - p2.x
  const dx3 = p0.x - p1.x + p2.x - p3.x
  const dy1 = p1.y - p2.y
  const dy2 = p3.y - p2.y
  const dy3 = p0.y - p1.y + p2.y - p3.y
  if (Math.abs(dx3) < 1e-12 && Math.abs(dy3) < 1e-12) {
    return [p1.x - p0.x, p3.x - p0.x, p0.x, p1.y - p0.y, p3.y - p0.y, p0.y, 0, 0, 1]
  }
  const den = dx1 * dy2 - dx2 * dy1
  if (Math.abs(den) < 1e-12) {
    return [p1.x - p0.x, p3.x - p0.x, p0.x, p1.y - p0.y, p3.y - p0.y, p0.y, 0, 0, 1]
  }
  const g = (dx3 * dy2 - dx2 * dy3) / den
  const h = (dx1 * dy3 - dx3 * dy1) / den
  return [
    p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x,
    p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y,
    g, h, 1
  ]
}

/** Standard 3x3 inverse; null for a singular matrix. */
export function invert3x3(m: Mat3): Mat3 | null {
  const a = m[0], b = m[1], c = m[2]
  const d = m[3], e = m[4], f = m[5]
  const g = m[6], h = m[7], i = m[8]
  const A = e * i - f * h
  const B = c * h - b * i
  const C = b * f - c * e
  const D = f * g - d * i
  const E = a * i - c * g
  const F = c * d - a * f
  const G = d * h - e * g
  const H = b * g - a * h
  const I = a * e - b * d
  const det = a * A + b * D + c * G
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null
  const inv = 1 / det
  return [
    A * inv, B * inv, C * inv,
    D * inv, E * inv, F * inv,
    G * inv, H * inv, I * inv
  ]
}

export interface WarpResult {
  /** RGBA straight-alpha pixels for the quad's bounding box. */
  data: Uint8ClampedArray
  /** Bounding-box origin in canvas pixels. */
  x: number
  y: number
  width: number
  height: number
}

const MAX_WARP_PIXELS = 32 * 1024 * 1024

/**
 * Warp an RGBA raster (top-left origin, straight alpha) onto `quad` by inverse
 * homography, with bilinear sampling in premultiplied space so transparent pixels
 * cannot bleed dark fringes into glyph edges.
 *
 * Returns the tight bounding box plus its pixels, or null when the quad is degenerate
 * or the projection would allocate an unreasonable surface (the caller falls back).
 */
export function warpRGBA(
  source: Uint8ClampedArray,
  sourceWidth: number,
  sourceHeight: number,
  quad: TiltQuad
): WarpResult | null {
  const sw = Math.round(sourceWidth)
  const sh = Math.round(sourceHeight)
  if (!(sw > 0) || !(sh > 0) || source.length < sw * sh * 4) return null

  const b = quadBounds(quad)
  if (!Number.isFinite(b.w) || !Number.isFinite(b.h) || b.w <= 0 || b.h <= 0) return null
  const x0 = Math.floor(b.x) - 1
  const y0 = Math.floor(b.y) - 1
  const width = Math.ceil(b.x + b.w) + 1 - x0
  const height = Math.ceil(b.y + b.h) + 1 - y0
  if (width <= 0 || height <= 0 || width * height > MAX_WARP_PIXELS) return null

  const local: TiltQuad = {
    topLeft: { x: quad.topLeft.x - x0, y: quad.topLeft.y - y0 },
    topRight: { x: quad.topRight.x - x0, y: quad.topRight.y - y0 },
    bottomRight: { x: quad.bottomRight.x - x0, y: quad.bottomRight.y - y0 },
    bottomLeft: { x: quad.bottomLeft.x - x0, y: quad.bottomLeft.y - y0 }
  }
  const inverse = invert3x3(unitSquareToQuad(local))
  if (!inverse) return null

  const out = new Uint8ClampedArray(width * height * 4)
  const m0 = inverse[0], m1 = inverse[1], m2 = inverse[2]
  const m3 = inverse[3], m4 = inverse[4], m5 = inverse[5]
  const m6 = inverse[6], m7 = inverse[7], m8 = inverse[8]
  const maxX = sw - 1
  const maxY = sh - 1

  for (let y = 0; y < height; y++) {
    const py = y + 0.5
    for (let x = 0; x < width; x++) {
      const px = x + 0.5
      const den = m6 * px + m7 * py + m8
      if (Math.abs(den) < 1e-12) continue
      const u = (m0 * px + m1 * py + m2) / den
      const v = (m3 * px + m4 * py + m5) / den
      if (u < 0 || u > 1 || v < 0 || v > 1) continue

      // Pixel-centre mapping: u=0 is the left edge of source pixel 0.
      const fx = u * sw - 0.5
      const fy = v * sh - 0.5
      let ix = Math.floor(fx)
      let iy = Math.floor(fy)
      const tx = fx - ix
      const ty = fy - iy
      if (ix < 0) ix = 0
      if (iy < 0) iy = 0
      if (ix > maxX) ix = maxX
      if (iy > maxY) iy = maxY
      const ix1 = ix < maxX ? ix + 1 : ix
      const iy1 = iy < maxY ? iy + 1 : iy

      const i00 = (iy * sw + ix) * 4
      const i10 = (iy * sw + ix1) * 4
      const i01 = (iy1 * sw + ix) * 4
      const i11 = (iy1 * sw + ix1) * 4
      const w00 = (1 - tx) * (1 - ty)
      const w10 = tx * (1 - ty)
      const w01 = (1 - tx) * ty
      const w11 = tx * ty

      const a00 = source[i00 + 3]
      const a10 = source[i10 + 3]
      const a01 = source[i01 + 3]
      const a11 = source[i11 + 3]
      const alpha = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11
      if (alpha <= 0) continue
      const r = source[i00] * a00 * w00 + source[i10] * a10 * w10 + source[i01] * a01 * w01 + source[i11] * a11 * w11
      const g = source[i00 + 1] * a00 * w00 + source[i10 + 1] * a10 * w10 + source[i01 + 1] * a01 * w01 + source[i11 + 1] * a11 * w11
      const bl = source[i00 + 2] * a00 * w00 + source[i10 + 2] * a10 * w10 + source[i01 + 2] * a01 * w01 + source[i11 + 2] * a11 * w11

      const o = (y * width + x) * 4
      out[o] = r / alpha
      out[o + 1] = g / alpha
      out[o + 2] = bl / alpha
      out[o + 3] = alpha
    }
  }

  return { data: out, x: x0, y: y0, width, height }
}
