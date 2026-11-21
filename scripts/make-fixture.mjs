/**
 * Builds tmp/smoke.mp4 (30 fps CFR test pattern + sine tone) for the verification
 * scripts. No process.exit(): tearing libuv down under a pending stdout write
 * asserts on Windows (`UV_HANDLE_CLOSING`, exit 0xC0000409).
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { execFileSync } from 'child_process'
import ffmpegPath from 'ffmpeg-static'

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(here, '..')
const OUT_DIR = path.join(ROOT, 'tmp')
const OUT = path.join(OUT_DIR, 'smoke.mp4')

if (fs.existsSync(OUT) && fs.statSync(OUT).size > 1000) {
  console.log(`fixture already present: ${OUT}`)
} else {
  fs.mkdirSync(OUT_DIR, { recursive: true })

  execFileSync(
    ffmpegPath,
    [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
      '-t', '6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      '-shortest',
      OUT
    ],
    { stdio: 'inherit' }
  )

  console.log(`fixture written: ${OUT} (${fs.statSync(OUT).size} bytes)`)
}
