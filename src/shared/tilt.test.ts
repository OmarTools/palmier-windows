import { describe, expect, it } from 'vitest'
import { defaultTransform } from './model'
import {
  hasTilt,
  invert3x3,
  quadContains,
  textTiltCorners,
  unitSquareToQuad,
  warpRGBA,
  type TiltQuad
} from './tilt'

const rect = { x: 0, y: 0, w: 100, h: 100 }
const pivot = { x: 50, y: 50 }

function transform(over: Partial<ReturnType<typeof defaultTransform>> = {}) {
  return { ...defaultTransform(), width: 0.1, height: 0.1, ...over }
}

describe('TextTiltGeometry corners', () => {
  it('returns the rect itself with no tilt or rotation', () => {
    const q = textTiltCorners(rect, pivot, transform(), 1000, 1000)
    expect(q.topLeft).toEqual({ x: 0, y: 0 })
    expect(q.topRight).toEqual({ x: 100, y: 0 })
    expect(q.bottomRight).toEqual({ x: 100, y: 100 })
    expect(q.bottomLeft).toEqual({ x: 0, y: 100 })
  })

  it('rotates the box about its pivot when only Z rotation is set', () => {
    const q = textTiltCorners(rect, pivot, transform({ rotation: 90 }), 1000, 1000)
    expect(q.topLeft.x).toBeCloseTo(100, 6)
    expect(q.topLeft.y).toBeCloseTo(0, 6)
    expect(q.topRight.x).toBeCloseTo(100, 6)
    expect(q.topRight.y).toBeCloseTo(100, 6)
    expect(q.bottomRight.x).toBeCloseTo(0, 6)
    expect(q.bottomRight.y).toBeCloseTo(100, 6)
    expect(q.bottomLeft.x).toBeCloseTo(0, 6)
    expect(q.bottomLeft.y).toBeCloseTo(0, 6)
  })

  it('projects Y tilt with the pinhole focal, converging the far edge', () => {
    const q = textTiltCorners(rect, pivot, transform({ rotationY: 60 }), 1000, 1000)
    // Focal 2000 px: left edge (depth +43.3) scales 0.97881, right (depth -43.3)
    // scales 1.02213. The left half-width is therefore smaller than the right one.
    expect(q.topLeft.x).toBeCloseTo(25.5298, 3)
    expect(q.topLeft.y).toBeCloseTo(1.0596, 3)
    expect(q.topRight.x).toBeCloseTo(75.5533, 3)
    expect(q.topRight.y).toBeCloseTo(-1.1066, 3)
    expect(q.bottomRight.y).toBeCloseTo(101.1066, 3)
    expect(q.bottomLeft.y).toBeCloseTo(98.9404, 3)
    const leftHeight = q.bottomLeft.y - q.topLeft.y
    const rightHeight = q.bottomRight.y - q.topRight.y
    expect(rightHeight).toBeGreaterThan(leftHeight)
  })

  it('keeps X tilt symmetric about the horizontal axis', () => {
    const q = textTiltCorners(rect, pivot, transform({ rotationX: 60 }), 1000, 1000)
    // Top edge is the far one (depth +43.3, scale 0.97881); bottom is near (1.02213).
    expect(q.topLeft.x).toBeCloseTo(1.0596, 3)
    expect(q.topRight.x).toBeCloseTo(98.9404, 3)
    expect(q.bottomLeft.x).toBeCloseTo(-1.1066, 3)
    expect(q.bottomRight.x).toBeCloseTo(101.1066, 3)
    expect(q.topLeft.y).toBeCloseTo(25.5298, 3)
    expect(q.bottomLeft.y).toBeCloseTo(75.5533, 3)
  })

  it('treats any non-zero axis as tilted and zero as untilted', () => {
    expect(hasTilt(transform())).toBe(false)
    expect(hasTilt(transform({ rotationX: 1 }))).toBe(true)
    expect(hasTilt(transform({ rotationY: -1 }))).toBe(true)
  })
})

describe('tilt hit test', () => {
  it('accepts the centre and rejects points outside the quad', () => {
    const q = textTiltCorners(rect, pivot, transform({ rotationY: 60 }), 1000, 1000)
    expect(quadContains(q, { x: 50, y: 50 })).toBe(true)
    expect(quadContains(q, { x: 50, y: 0.5 })).toBe(true)
    expect(quadContains(q, { x: 2, y: 2 })).toBe(false)
    expect(quadContains(q, { x: 99, y: 99 })).toBe(false)
  })
})

describe('projective warp', () => {
  it('maps the unit square onto an axis-aligned quad', () => {
    const q: TiltQuad = {
      topLeft: { x: 10, y: 20 },
      topRight: { x: 30, y: 20 },
      bottomRight: { x: 30, y: 60 },
      bottomLeft: { x: 10, y: 60 }
    }
    const m = unitSquareToQuad(q)
    expect(invert3x3(m)).not.toBeNull()
    const inverse = invert3x3(m)!
    const at = (u: number, v: number) => {
      const den = inverse[6] * u + inverse[7] * v + inverse[8]
      return {
        u: (inverse[0] * u + inverse[1] * v + inverse[2]) / den,
        v: (inverse[3] * u + inverse[4] * v + inverse[5]) / den
      }
    }
    const centre = at(20, 40)
    expect(centre.u).toBeCloseTo(0.5, 9)
    expect(centre.v).toBeCloseTo(0.5, 9)
  })

  it('warps a 1x1 red pixel onto a quad and leaves the bounding box transparent', () => {
    const source = new Uint8ClampedArray([255, 0, 0, 255])
    const quad: TiltQuad = {
      topLeft: { x: 10, y: 10 },
      topRight: { x: 20, y: 10 },
      bottomRight: { x: 20, y: 20 },
      bottomLeft: { x: 10, y: 20 }
    }
    const res = warpRGBA(source, 1, 1, quad)!
    expect(res).not.toBeNull()
    expect(res.x).toBe(9)
    expect(res.y).toBe(9)
    expect(res.width).toBe(12)
    expect(res.height).toBe(12)
    const pixel = (x: number, y: number) => {
      const o = (y * res.width + x) * 4
      return [res.data[o], res.data[o + 1], res.data[o + 2], res.data[o + 3]]
    }
    // Centre of the quad (local 5,5) is opaque red.
    expect(pixel(5, 5)).toEqual([255, 0, 0, 255])
    // The one-pixel margin outside the quad is untouched.
    expect(pixel(0, 0)[3]).toBe(0)
    expect(pixel(11, 11)[3]).toBe(0)
  })

  it('refuses degenerate quads and empty sources', () => {
    const source = new Uint8ClampedArray(4)
    const degenerate: TiltQuad = {
      topLeft: { x: 0, y: 0 },
      topRight: { x: 0, y: 0 },
      bottomRight: { x: 0, y: 0 },
      bottomLeft: { x: 0, y: 0 }
    }
    expect(warpRGBA(source, 1, 1, degenerate)).toBeNull()
    expect(warpRGBA(new Uint8ClampedArray(0), 1, 1, {
      topLeft: { x: 0, y: 0 },
      topRight: { x: 1, y: 0 },
      bottomRight: { x: 1, y: 1 },
      bottomLeft: { x: 0, y: 1 }
    })).toBeNull()
  })
})
