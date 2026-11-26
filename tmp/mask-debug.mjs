import { inflateSync } from 'node:zlib'
import { roundedMaskPng } from '../src/main/export/edgeMask.ts'
const buf = roundedMaskPng(200, 100, 0.5, 0)
let off = 8, w = 0, h = 0; const idat = []
while (off < buf.length) {
  const len = buf.readUInt32BE(off)
  const type = buf.toString('ascii', off + 4, off + 8)
  const data = buf.subarray(off + 8, off + 8 + len)
  if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4) }
  if (type === 'IDAT') idat.push(data)
  off += 12 + len
}
const raw = inflateSync(Buffer.concat(idat))
const px = Buffer.alloc(w * h)
for (let y = 0; y < h; y++) raw.copy(px, y * w, y * (w + 1) + 1, y * (w + 1) + 1 + w)
console.log('size', w, h)
for (const y of [10, 12, 14, 16, 20, 25, 30]) {
  console.log('y=' + y, [10, 12, 14, 16, 20, 25, 30].map((x) => px[y * w + x]).join(','))
}
