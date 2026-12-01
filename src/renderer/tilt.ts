/**
 * Canvas side of the projective text tilt.
 *
 * `warpTextRaster` runs the shared homography sampler (`warpRGBA`) over the raster the
 * preview already drew, so the preview and the exporter's exact-raster path consume
 * the same pixels. Flips are baked by swapping which source corner feeds which
 * projected corner — the geometry stays the one `TextTiltGeometry` produces.
 */
import type { Transform } from '@shared/model'
import { hasTilt, textTiltCorners, warpRGBA, type TiltQuad, type TiltRect } from '@shared/tilt'

export interface WarpedRaster {
  canvas: HTMLCanvasElement
  /** bounding-box origin in canvas pixels */
  x: number
  y: number
  w: number
  h: number
}

const sourcePixels = new WeakMap<HTMLCanvasElement, ImageData>()

function pixelsOf(canvas: HTMLCanvasElement): ImageData | null {
  const hit = sourcePixels.get(canvas)
  if (hit) return hit
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
  sourcePixels.set(canvas, data)
  return data
}

function flippedQuad(quad: TiltQuad, flipX: boolean, flipY: boolean): TiltQuad {
  let q = quad
  if (flipX) {
    q = {
      topLeft: q.topRight,
      topRight: q.topLeft,
      bottomRight: q.bottomLeft,
      bottomLeft: q.bottomRight
    }
  }
  if (flipY) {
    q = {
      topLeft: q.bottomLeft,
      topRight: q.bottomRight,
      bottomRight: q.topRight,
      bottomLeft: q.topLeft
    }
  }
  return q
}

/**
 * Project `rect` (the raster's untransformed destination box) around the transform's
 * pivot and resample the raster onto the resulting quad. Null when there is no tilt or
 * the projection is degenerate, so callers can fall back to the affine draw.
 */
export function warpTextRaster(
  raster: HTMLCanvasElement,
  rect: TiltRect,
  transform: Transform,
  canvasWidth: number,
  canvasHeight: number
): WarpedRaster | null {
  if (!hasTilt(transform)) return null
  const pivot = { x: transform.centerX * canvasWidth, y: transform.centerY * canvasHeight }
  const quad = textTiltCorners(rect, pivot, transform, canvasWidth, canvasHeight)
  const src = pixelsOf(raster)
  if (!src) return null
  const res = warpRGBA(src.data, raster.width, raster.height, flippedQuad(quad, transform.flipHorizontal, transform.flipVertical))
  if (!res) return null
  const canvas = document.createElement('canvas')
  canvas.width = res.width
  canvas.height = res.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const image = ctx.createImageData(res.width, res.height)
  image.data.set(res.data)
  ctx.putImageData(image, 0, 0)
  return { canvas, x: res.x, y: res.y, w: res.width, h: res.height }
}

/** Draw a warped raster onto the target at its canvas-space bounding box. */
export function drawTiltedLayer(
  target: CanvasRenderingContext2D,
  raster: HTMLCanvasElement,
  rect: TiltRect,
  transform: Transform,
  canvasWidth: number,
  canvasHeight: number
): boolean {
  const warped = warpTextRaster(raster, rect, transform, canvasWidth, canvasHeight)
  if (!warped) return false
  target.drawImage(warped.canvas, warped.x, warped.y)
  return true
}
