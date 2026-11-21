// Probe: how does this build's ffmpeg drawtext handle (1) multi-line centering,
// (2) Arabic shaping/RTL, (3) CJK glyphs with an arial fontfile?
import { spawn } from 'child_process'
import { createRequire } from 'module'
import fs from 'fs'
import path from 'path'

const require = createRequire(import.meta.url)
const ff = require('ffmpeg-static')
const fonts = 'C:\\Windows\\Fonts'
const out = path.resolve('tmp')

function run(args) {
  return new Promise((resolve, reject) => {
    const ch = spawn(ff, ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true })
    let err = ''
    ch.stderr.on('data', (d) => (err += d.toString()))
    ch.on('error', reject)
    ch.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(0, 400)))))
  })
}

async function runOk() {}

// 1. Multi-line, centered: do both lines center, or start at the same x?
await run([
  '-y', '-f', 'lavfi', '-i', 'color=black:s=480x200',
  '-vf',
  "drawtext=text='MMMMMM\\nII':fontfile='C\\:/Windows/Fonts/arial.ttf':fontsize=48:fontcolor=white:x=(w-tw)/2:y=(h-th)/2",
  '-frames:v', '1', path.join(out, 'dt-center.png')
])

// 2. Arabic: is it shaped (joined, RTL) or isolated boxes?
await run([
  '-y', '-f', 'lavfi', '-i', 'color=black:s=480x200',
  '-vf',
  "drawtext=text='مرحبا بالعالم':fontfile='C\\:/Windows/Fonts/arial.ttf':fontsize=48:fontcolor=white:x=10:y=(h-th)/2",
  '-frames:v', '1', path.join(out, 'dt-arabic.png')
])

// 3. CJK with arial (no CJK coverage): boxes or glyphs?
await run([
  '-y', '-f', 'lavfi', '-i', 'color=black:s=480x200',
  '-vf',
  "drawtext=text='你好世界':fontfile='C\\:/Windows/Fonts/arial.ttf':fontsize=48:fontcolor=white:x=10:y=(h-th)/2",
  '-frames:v', '1', path.join(out, 'dt-cjk.png')
])

console.log('ok:', fs.readdirSync(out).filter((f) => f.startsWith('dt-')).join(', '))
