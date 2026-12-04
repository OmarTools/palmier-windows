/**
 * FFmpeg / ffprobe helpers shared by export, frame capture and media inspection.
 */
import { spawn } from 'child_process'
import path from 'path'

let ffmpegPath: string | null = null
let ffprobePath: string | null = null

/**
 * Electron's `fs` reads through `app.asar`, but `child_process.spawn` does not: a
 * binary addressed as `resources/app.asar/...` cannot be executed. electron-builder's
 * `asarUnpack` writes the real file beside it under `app.asar.unpacked`, so packaged
 * paths are redirected there. Dev paths never contain the marker and pass through.
 */
function unpackedBinary(file: string): string {
  const marker = `${path.sep}app.asar${path.sep}`
  return file.includes(marker) ? file.replace(marker, `${path.sep}app.asar.unpacked${path.sep}`) : file
}

export function resolveFfmpeg(): string {
  if (ffmpegPath) return ffmpegPath
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    ffmpegPath = unpackedBinary(require('ffmpeg-static') as string)
  } catch {
    ffmpegPath = 'ffmpeg'
  }
  return ffmpegPath
}

export function resolveFfprobe(): string {
  if (ffprobePath) return ffprobePath
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const p = require('ffprobe-static') as { path: string }
    ffprobePath = unpackedBinary(p.path)
  } catch {
    ffprobePath = 'ffprobe'
  }
  return ffprobePath
}

export interface RunResult { code: number; stdout: string; stderr: string }

export function run(bin: string, args: string[], options: { timeoutMs?: number; onStderr?: (line: string) => void } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = options.timeoutMs
      ? setTimeout(() => { if (!settled) { settled = true; child.kill('SIGKILL'); reject(new Error(`${path.basename(bin)} timed out`)) } }, options.timeoutMs)
      : null
    child.stdout.on('data', (d) => { stdout += d.toString() })
    child.stderr.on('data', (d) => {
      const text = d.toString()
      stderr += text
      if (options.onStderr) for (const line of text.split(/\r?\n/)) if (line.trim()) options.onStderr(line)
    })
    child.on('error', (e) => { if (timer) clearTimeout(timer); if (!settled) { settled = true; reject(e) } })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (settled) return
      settled = true
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

export async function runFfmpeg(args: string[], options: { timeoutMs?: number; onStderr?: (line: string) => void } = {}): Promise<RunResult> {
  const res = await run(resolveFfmpeg(), ['-hide_banner', '-y', ...args], options)
  if (res.code !== 0) {
    const tail = res.stderr.split(/\r?\n/).filter(Boolean).slice(-6).join('\n')
    throw new Error(`ffmpeg failed (exit ${res.code}):\n${tail}`)
  }
  return res
}

export interface MediaProbe {
  duration: number
  width?: number
  height?: number
  fps?: number
  hasAudio: boolean
  hasVideo: boolean
  codec?: string
  rotation?: number
}

export async function probe(file: string): Promise<MediaProbe> {
  const res = await run(resolveFfprobe(), [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format', '-show_streams',
    file
  ], { timeoutMs: 30_000 })
  if (res.code !== 0) throw new Error(`ffprobe failed for ${file}: ${res.stderr.slice(0, 400)}`)
  const info = JSON.parse(res.stdout || '{}')
  const streams: any[] = info.streams ?? []
  const video = streams.find((s) => s.codec_type === 'video')
  const audio = streams.find((s) => s.codec_type === 'audio')
  let fps: number | undefined
  if (video?.avg_frame_rate && video.avg_frame_rate !== '0/0') {
    const [n, d] = video.avg_frame_rate.split('/').map(Number)
    if (d) fps = n / d
  }
  let rotation = 0
  const tags = video?.tags ?? {}
  if (tags.rotate) rotation = Number(tags.rotate) || 0
  const side = video?.side_data_list?.find((sd: any) => sd.rotation !== undefined)
  if (side) rotation = Number(side.rotation) || rotation

  return {
    duration: Number(info.format?.duration ?? 0) || 0,
    width: video?.width,
    height: video?.height,
    fps: fps && Number.isFinite(fps) ? Math.round(fps * 1000) / 1000 : undefined,
    hasAudio: !!audio,
    hasVideo: !!video,
    codec: video?.codec_name,
    rotation
  }
}

/** Extract a single frame at `seconds` as PNG bytes. */
export async function extractFrame(file: string, seconds: number, maxPixelSize = 1920): Promise<Buffer> {
  const args = [
    '-ss', String(Math.max(0, seconds)),
    '-i', file,
    '-frames:v', '1',
    '-vf', `scale='min(${maxPixelSize},iw)':-2`,
    '-f', 'image2',
    'pipe:1'
  ]
  const chunks: Buffer[] = []
  await new Promise<RunResult>((resolve, reject) => {
    const child = spawn(resolveFfmpeg(), ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true })
    let stderr = ''
    child.stdout.on('data', (d) => chunks.push(d as Buffer))
    child.stderr.on('data', (d) => { stderr += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve({ code, stdout: '', stderr })
      else reject(new Error(`frame extract failed: ${stderr.slice(0, 300)}`))
    })
  })
  if (!chunks.length) throw new Error(`frame extract produced no image for ${file}`)
  return Buffer.concat(chunks)
}

export const VIDEO_EXTS = new Set(['.mov', '.mp4', '.m4v', '.mkv', '.avi', '.webm'])
export const AUDIO_EXTS = new Set(['.mp3', '.wav', '.aac', '.m4a', '.aiff', '.aifc', '.caf', '.flac', '.ogg', '.opus', '.wma'])
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.tiff', '.tif', '.bmp', '.webp', '.heic', '.avif'])
export const SUBTITLE_EXTS = new Set(['.srt', '.vtt'])

export function kindForExtension(ext: string): 'video' | 'audio' | 'image' | 'subtitle' | null {
  const e = ext.toLowerCase()
  if (VIDEO_EXTS.has(e)) return 'video'
  if (AUDIO_EXTS.has(e)) return 'audio'
  if (IMAGE_EXTS.has(e)) return 'image'
  if (SUBTITLE_EXTS.has(e)) return 'subtitle'
  return null
}
