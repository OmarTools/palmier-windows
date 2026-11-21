// Builds tmp/click-120.wav — 10 s of 120 BPM clicks (0.5 s grid, 4 kHz bursts)
// for detect_beats integration testing.
import { execFileSync } from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.join(root, 'tmp', 'click-120.wav')

// 0.03 s burst of 4 kHz sine every 0.5 s → attack every beat.
const expr = '0.9*sin(2*PI*4000*t)*lt(mod(t\\,0.5)\\,0.03)'
execFileSync(ffmpegPath, [
  '-y', '-f', 'lavfi', '-i', `aevalsrc=${expr}:s=44100:d=10`,
  '-ac', '1', '-c:a', 'pcm_s16le', out
], { stdio: 'pipe' })
console.log(out)
