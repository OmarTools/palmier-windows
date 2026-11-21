/** Prints mean RGB (and luma) of images, for tone forensics. */
import { spawn } from 'child_process'
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const FF = require('ffmpeg-static')
const W = 640, H = 360, S = W * H * 3

function raw(input) {
  return new Promise((res, rej) => {
    const p = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input,
      '-vf', `scale=${W}:${H}:flags=bilinear,format=rgb24`, '-f', 'rawvideo', '-'], { windowsHide: true })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    p.on('error', rej)
    p.on('close', (c) => c === 0 ? res(Buffer.concat(chunks).subarray(0, S)) : rej(new Error(`ffmpeg ${c} for ${input}`)))
  })
}

for (const f of process.argv.slice(2)) {
  try {
    const b = await raw(f)
    let r = 0, g = 0, bl = 0
    for (let i = 0; i < b.length; i += 3) { r += b[i]; g += b[i + 1]; bl += b[i + 2] }
    const n = b.length / 3
    console.log(`${f.split(/[\\/]/).pop().padEnd(12)} R=${(r / n).toFixed(1)} G=${(g / n).toFixed(1)} B=${(bl / n).toFixed(1)}`)
  } catch (e) {
    console.log(`${f}: ${e.message}`)
  }
}
