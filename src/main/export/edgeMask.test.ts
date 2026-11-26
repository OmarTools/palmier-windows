/**
 * Rounded/soft edge masks — the export side of `applyEdgeRounding`.
 *
 * The geometry is what matters here: the preview insets the rounded rect by the
 * feather and blurs the mask, so a mask that is off by the inset (or by the
 * radius) would show as a different corner on every export. The PNG itself is
 * decoded with `zlib` so the assertions are about pixels, not bytes.
 */
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { roundedMaskPng } from './edgeMask'

function decodeGrayPng(buf: Buffer): { w: number; h: number; pixels: Buffer } {
  expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  let off = 8
  let w = 0
  let h = 0
  const idat: Buffer[] = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      w = data.readUInt32BE(0)
      h = data.readUInt32BE(4)
      expect(data[8]).toBe(8) // bit depth
      expect(data[9]).toBe(0) // grayscale, no alpha channel
    }
    if (type === 'IDAT') idat.push(data)
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = w + 1
  const pixels = Buffer.alloc(w * h)
  for (let y = 0; y < h; y++) {
    expect(raw[y * stride]).toBe(0) // filter: None
    raw.copy(pixels, y * w, y * stride + 1, y * stride + 1 + w)
  }
  return { w, h, pixels }
}

const at = (img: { w: number; pixels: Buffer }, x: number, y: number): number => img.pixels[y * img.w + x]

describe('rounded edge mask', () => {
  it('is opaque inside the shape and transparent at the corners', () => {
    const img = decodeGrayPng(roundedMaskPng(200, 100, 0.5, 0))
    expect(img.w).toBe(200)
    expect(img.h).toBe(100)
    expect(at(img, 100, 50)).toBe(255) // centre
    expect(at(img, 0, 0)).toBe(0) // top-left corner (radius 50)
    expect(at(img, 199, 0)).toBe(0)
    expect(at(img, 0, 99)).toBe(0)
    expect(at(img, 199, 99)).toBe(0)
    // radius = 0.5 · min(200, 100) = 50, so the top edge's straight span is opaque
    expect(at(img, 100, 0)).toBe(255)
  })

  it('antialiases the arc', () => {
    // A pixel centre sitting on the corner arc of the 50 px radius is partially covered.
    const img = decodeGrayPng(roundedMaskPng(200, 100, 0.5, 0))
    // circle centre (25, 25), radius 25: the arc passes through (7.32, 7.32)
    const nearArc = at(img, 7, 7)
    expect(nearArc).toBeGreaterThan(0)
    expect(nearArc).toBeLessThan(255)
    expect(at(img, 1, 1)).toBe(0)
  })

  it('softness feathers the inset edge', () => {
    // feather = 0.5 · radius = 25 → the shape is inset 25 px and the ramp spans ±50 px
    const img = decodeGrayPng(roundedMaskPng(200, 100, 0.5, 0.5))
    expect(at(img, 100, 50)).toBe(255)
    // the feather reaches well past the extreme corner, so it is nearly transparent
    expect(at(img, 0, 0)).toBeLessThan(8)
    const edge = at(img, 0, 50) // just inside the inset boundary (x = 12.5)
    expect(edge).toBeGreaterThan(0)
    expect(edge).toBeLessThan(255)
  })

  it('rounding 0 still produces a square mask (softness is ignored, as in preview)', () => {
    const img = decodeGrayPng(roundedMaskPng(32, 32, 0, 1))
    expect(at(img, 0, 0)).toBe(255)
    expect(at(img, 31, 31)).toBe(255)
  })
})

