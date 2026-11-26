/**
 * Rounded / soft clip edges — the exporter's counterpart to the compositor's
 * `applyEdgeRounding`.
 *
 * The preview builds the mask on the layer canvas: a rounded rectangle inset by
 * `feather` (with the corner radius reduced by the same inset), filled with
 * `destination-in`, and blurred by `feather` when it is wider than half a pixel.
 * Export cannot run a canvas, so the same geometry is rasterized here once per
 * unique `(width, height, rounding, softness)` and fed to FFmpeg as a static
 * grayscale PNG (`alphamerge` reads it as the layer's alpha).
 *
 * A PNG per geometry rather than a per-frame `geq` matters: the mask is constant,
 * and geq evaluates an expression for every pixel of every frame (`rounded
 * 1080p` measured at ~27 fps, slower than realtime). Rasterizing here costs a
 * few tens of milliseconds once, and `alphamerge` is free.
 *
 * The soft edge is a smoothstep across `±2·feather` around the inset boundary.
 * The preview's `blur(featherpx)` is a Gaussian whose visible transition is
 * roughly that wide, so the two agree to within antialiasing at normal softness.
 */
import { deflateSync } from 'node:zlib'

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

// ---------------------------------------------------------------------------
// minimal PNG writer (8-bit grayscale, no interlace)
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([head, body, crc])
}

function encodeGrayPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // color type: grayscale
  ihdr[10] = 0 // deflate
  ihdr[11] = 0 // adaptive filtering
  ihdr[12] = 0 // no interlace

  // One filter byte (None) per scanline keeps the encoder trivial; the mask is
  // flat white/black, so deflate still compresses it to a few kilobytes.
  const stride = width + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0
    raw.set(pixels.subarray(y * width, (y + 1) * width), y * stride + 1)
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------------------------------------------------------------------------
// mask geometry
// ---------------------------------------------------------------------------

/** Signed distance to the inset rounded rectangle at pixel centres. */
function roundedRectDistance(
  x: number,
  y: number,
  w: number,
  h: number,
  inset: number,
  radius: number
): number {
  const halfW = Math.max(0.5, (w - inset * 2) / 2)
  const halfH = Math.max(0.5, (h - inset * 2) / 2)
  const rr = Math.max(0.01, radius - inset)
  const qx = Math.abs(x - w / 2) - (halfW - rr)
  const qy = Math.abs(y - h / 2) - (halfH - rr)
  const outside = Math.sqrt(Math.max(qx, 0) ** 2 + Math.max(qy, 0) ** 2)
  return Math.min(Math.max(qx, qy), 0) + outside - rr
}

/**
 * `applyEdgeRounding`'s alpha for one layer, as an 8-bit grayscale raster.
 *
 * `rounding` / `softness` are the clip's 0..1 values; the radius is half the
 * short edge at 1, exactly as the preview computes it.
 */
export function roundedMaskPng(
  width: number,
  height: number,
  rounding: number,
  softness: number
): Buffer {
  const w = Math.max(2, Math.round(width))
  const h = Math.max(2, Math.round(height))
  const radius = clamp01(rounding) * 0.5 * Math.min(w, h)
  const feather = clamp01(softness) * radius
  const inset = feather
  const pixels = new Uint8Array(w * h)

  for (let y = 0; y < h; y++) {
    const py = y + 0.5
    for (let x = 0; x < w; x++) {
      const d = roundedRectDistance(x + 0.5, py, w, h, inset, radius)
      let alpha: number
      if (feather <= 0.5) {
        // Hard corner with one pixel of coverage antialiasing.
        alpha = clamp01(0.5 - d)
      } else {
        // Smoothstep centred on the inset boundary, reaching 0/1 at ±2·feather.
        const t = clamp01(0.5 - d / (4 * feather))
        alpha = t * t * (3 - 2 * t)
      }
      pixels[y * w + x] = Math.round(alpha * 255)
    }
  }

  return encodeGrayPng(w, h, pixels)
}
