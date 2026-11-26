/**
 * Rounded-edge export check: builds the real filter graph for a full-canvas clip
 * with edgeRounding = 1, runs FFmpeg on a yellow test source, and samples the
 * rendered frame. The pill's extreme corners must be transparent (black over the
 * black canvas) while the centre and the straight top edge stay pure yellow.
 *
 * Run: node node_modules/vite-node/vite-node.mjs tmp/rounded-export-e2e.mjs
 */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { buildFilterGraph } from '../src/main/export/exporter'
import { makeClip, makeTimeline, makeTrack } from '../src/shared/model'
import { resolveFfmpeg } from '../src/main/ffmpeg'

const dir = path.join(process.cwd(), 'tmp', 'rounded-e2e')
fs.rmSync(dir, { recursive: true, force: true })
fs.mkdirSync(dir, { recursive: true })
const ff = resolveFfmpeg()
const fail = (msg, detail) => {
  console.error('FAIL:', msg)
  if (detail) console.error(detail)
  process.exit(1)
}

const src = path.join(dir, 'src.mp4')
const made = spawnSync(
  ff,
  ['-f', 'lavfi', '-i', 'color=c=yellow:s=320x180:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', src],
  { encoding: 'utf8' }
)
if (made.status !== 0) fail('could not generate the source', made.stderr?.slice(-2000))

const clip = makeClip({
  id: 'c',
  mediaRef: 'm',
  startFrame: 0,
  durationFrames: 45,
  edgeRounding: 1,
  edgeSoftness: 0,
})
const timeline = makeTimeline({
  id: 'tl',
  fps: 30,
  width: 320,
  height: 180,
  tracks: [makeTrack({ id: 't', type: 'video', clips: [clip] })],
})
const manifest = {
  version: 2,
  folders: [],
  entries: [
    {
      id: 'm',
      name: 'src.mp4',
      type: 'video',
      duration: 2,
      source: { external: { absolutePath: src } },
    },
  ],
}
const res = buildFilterGraph(timeline, manifest, { includeAudio: false })
const masks = res.tempFiles.filter((f) => f.path.endsWith('.png'))
if (masks.length !== 1) fail(`expected one mask PNG, got ${masks.length}`)
if (res.warnings.some((w) => w.includes('square corners'))) fail('still warns about square corners')
for (const tf of res.tempFiles) {
  fs.mkdirSync(path.dirname(tf.path), { recursive: true })
  fs.writeFileSync(tf.path, tf.content)
}
console.log('mask:', masks[0].path, masks[0].content.length, 'bytes')
console.log('GRAPH:\n' + res.filterGraph)
console.log('graph has alphamerge:', res.filterGraph.includes('alphamerge'))

const out = path.join(dir, 'out.mp4')
const args = [...res.args, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', out]
const run = spawnSync(ff, args, { encoding: 'utf8' })
if (run.status !== 0) fail(`export failed (status ${run.status})`, run.stderr?.slice(-5000))

const raw = path.join(dir, 'frame.rgba')
const grab = spawnSync(ff, ['-ss', '0.5', '-i', out, '-frames:v', '1', '-vf', 'format=rgba', '-f', 'rawvideo', '-y', raw], {
  encoding: 'utf8',
})
if (grab.status !== 0) fail('could not extract the frame', grab.stderr?.slice(-2000))
const buf = fs.readFileSync(raw)
const W = 320
const H = 180
if (buf.length < W * H * 4) fail(`short frame: ${buf.length} bytes`)
const px = (x, y) => {
  const i = (y * W + x) * 4
  return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]
}
const yellow = (p) => p[0] > 200 && p[1] > 200 && p[2] < 80
const black = (p) => p[0] < 24 && p[1] < 24 && p[2] < 24

const centre = px(160, 90)
const top = px(160, 1)
const corner = px(1, 1)
const corner2 = px(318, 178)
console.log('centre', centre, 'top-mid', top, 'corner', corner, 'corner2', corner2)
if (!yellow(centre)) fail('centre is not yellow', centre)
if (!yellow(top)) fail('straight top edge is not yellow', top)
if (!black(corner)) fail('top-left corner was not rounded away', corner)
if (!black(corner2)) fail('bottom-right corner was not rounded away', corner2)

// soft edge: same geometry with softness 0.5 must produce intermediate pixels
const softClip = makeClip({
  id: 'c',
  mediaRef: 'm',
  startFrame: 0,
  durationFrames: 30,
  edgeRounding: 1,
  edgeSoftness: 0.25,
})
const softTimeline = { ...timeline, tracks: [makeTrack({ id: 't', type: 'video', clips: [softClip] })] }
const soft = buildFilterGraph(softTimeline, manifest, { includeAudio: false })
for (const tf of soft.tempFiles) {
  fs.mkdirSync(path.dirname(tf.path), { recursive: true })
  fs.writeFileSync(tf.path, tf.content)
}
const softOut = path.join(dir, 'soft.mp4')
const softRun = spawnSync(ff, [...soft.args, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', softOut], {
  encoding: 'utf8',
})
if (softRun.status !== 0) fail(`soft export failed (status ${softRun.status})`, softRun.stderr?.slice(-5000))
const softRaw = path.join(dir, 'soft.rgba')
spawnSync(ff, ['-ss', '0.5', '-i', softOut, '-frames:v', '1', '-vf', 'format=rgba', '-f', 'rawvideo', '-y', softRaw])
const sbuf = fs.readFileSync(softRaw)
const spx = (x, y) => {
  const i = (y * W + x) * 4
  return [sbuf[i], sbuf[i + 1], sbuf[i + 2]]
}
const mid = spx(160, 90)
const edgeSamples = []
for (let y = 0; y < 180; y++) edgeSamples.push(spx(20, y))
const partial = edgeSamples.filter((p) => p[0] > 40 && p[0] < 215)
console.log('soft centre', mid, 'partial edge samples', partial.length, partial.slice(0, 3))
if (!yellow(mid)) fail('soft mask lost the centre', mid)
if (!partial.length) fail('soft edge produced no intermediate pixels')

console.log('PASS: pill corners cut, straight edges intact, soft edge feathered')


