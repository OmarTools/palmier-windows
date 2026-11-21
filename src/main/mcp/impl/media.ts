/**
 * Media MCP tools — TypeScript port of `ToolExecutor+Import.swift`, `ToolExecutor+Media.swift`,
 * `ToolExecutor+CaptureFrame.swift`, `ToolExecutor+Organize.swift` and `ToolExecutor+Search.swift`.
 *
 * Tool-by-tool:
 *   inspect_media  — sampled video frames (data URLs) + 0–1 grid metadata, image data URL,
 *                    audio RMS waveform (256 buckets), SRT/VTT cue lists; video/audio speech is
 *                    transcribed on the spot with the local whisper backend (word timestamps via
 *                    `wordTimestamps`, segments in source seconds or project frames with clipId).
 *   search_media   — real lexical search over asset names, generation prompts, folder paths and
 *                    transcript text (subtitle files / any `transcript` field on an entry).
 *   import_media   — url (HTTPS download), path (file or recursive directory, referenced in
 *                    place), bytes (base64 → project media/), matte (ffmpeg solid-colour PNG).
 *   capture_frame  — composited active-timeline frame through the renderer frame bridge, or a raw
 *                    source frame through ffmpeg; both become real image assets.
 *   organize_media — createFolders → moves → renames → deletes as ONE undoable transaction.
 *
 * ASYNC NOTE: `inspect_media`, `import_media` and `capture_frame` await ffprobe/ffmpeg and the
 * renderer round-trip, so they are async handlers returning `Promise<ToolOutput>`;
 * `executeTool` must await handler results for those three. `search_media` and `organize_media`
 * are synchronous. Async handlers convert every failure into `err(...)` internally so a rejected
 * promise can never escape as an unhandled rejection.
 *
 * Every manifest/document mutation runs inside ONE `store.perform(action, work)` call, so a tool
 * call is a single undo step and a late throw rolls everything back. Asynchronous I/O always
 * happens BEFORE the `perform` block (perform's work must stay synchronous for rollback to work);
 * background URL downloads are finalized through `store.mutate`.
 */
import fs from 'fs'
import path from 'path'
import os from 'os'
import https from 'https'
import { spawn } from 'child_process'
import { randomBytes } from 'crypto'
import type { IncomingMessage } from 'http'
import {
  ToolOutput, ToolError, ok, err,
  validateUnknownKeys, requireString, optString, optInt, optNumber, optBool, optEnum,
  optStringArray, optObject, parseColor, colorToHex, parseAspectRatio, evenSize, store
} from '../helpers'
import * as ops from '../../ops'
import { transcribeFile, validateLanguage } from '../../analysis/transcript'
import { transcriptionMeta } from '../../analysis/timeline-transcript'
import {
  Clip, ClipType, MediaFolder, MediaImportInput, MediaManifestEntry, MediaSource, clipEnd,
  newId, ID_PREFIXES
} from '@shared/model'
import {
  probe, extractFrame, runFfmpeg, resolveFfmpeg, kindForExtension,
  VIDEO_EXTS, AUDIO_EXTS, IMAGE_EXTS, SUBTITLE_EXTS
} from '../../ffmpeg'
import type { MediaProbe } from '../../ffmpeg'
import { renderTimelineFrame } from '../../framebridge'

// ---------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------

const MATTE_ASPECTS = ['Project', '16:9', '9:16', '1:1', '4:3', '9:14', '2.4:1'] as const

/** Apple-reference date (2001-01-01) — matches the original's `MediaImportInput.createdAt`. */
const APPLE_EPOCH_MS = Date.parse('2001-01-01T00:00:00Z')

const DEFAULT_VIDEO_FRAMES = 6
const MAX_VIDEO_FRAMES = 12
const FRAME_SAMPLE_PIXEL = 512
const WAVEFORM_BUCKETS = 256
const SUBTITLE_CUE_LIMIT = 500
const MAX_INLINE_DOWNLOAD_BYTES = 32 * 1024 * 1024
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024 // 1 GB
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutes
const MAX_DOWNLOAD_REDIRECTS = 5
const MAX_BYTES_IMPORT = 64 * 1024 * 1024 // 64 MB decoded
const CAPTURE_NAME_LIMIT = 200
const MAX_FOLDER_DEPTH = 32
const MAX_SCAN_DEPTH = 12

const MIME_TO_EXT: Record<string, string> = {
  'video/mp4': 'mp4', 'video/mpeg4': 'mp4', 'video/quicktime': 'mov', 'video/x-m4v': 'm4v',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/aac': 'aac', 'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff', 'audio/aifc': 'aifc', 'audio/x-aifc': 'aifc',
  'audio/caf': 'caf', 'audio/x-caf': 'caf', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/tiff': 'tiff',
  'image/heic': 'heic', 'image/heif': 'heic',
  'application/x-subrip': 'srt', 'text/srt': 'srt', 'text/vtt': 'vtt'
}

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.tiff': 'image/tiff',
  '.tif': 'image/tiff', '.heic': 'image/heic', '.avif': 'image/avif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.gif': 'image/gif'
}

/** `language` → validated ISO 639-1 code (mirrors `ToolExecutor.parseLocale`). */
function inspectLanguage(args: Record<string, unknown>): string | undefined {
  const raw = optString(args, 'language')
  return raw !== undefined ? validateLanguage(raw, 'inspect_media') : undefined
}

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

const toError = (e: unknown): ToolOutput =>
  e instanceof ToolError ? err(e.message) : err(e instanceof Error && e.message ? e.message : String(e))

const round3 = (n: number): number => Math.round(n * 1000) / 1000

const appleNow = (): number => (Date.now() - APPLE_EPOCH_MS) / 1000

function supportedExtensionsMessage(): string {
  const fmt = (set: Set<string>): string => [...set].map((e) => e.slice(1)).join(', ')
  return `Supported: video (${fmt(VIDEO_EXTS)}), audio (${fmt(AUDIO_EXTS)}), ` +
    `image (${fmt(IMAGE_EXTS)}), subtitles (${fmt(SUBTITLE_EXTS)}).`
}

function extForMime(mime: string): string {
  const ext = MIME_TO_EXT[mime.trim().toLowerCase()]
  if (!ext) {
    throw new ToolError(
      `Unsupported mimeType '${mime}'. Accepted: ${Object.keys(MIME_TO_EXT).join(', ')}.`
    )
  }
  return ext
}

/** `00:03.25` — minutes, seconds, centiseconds. */
function frameLabelAt(seconds: number): string {
  const t = Math.max(0, seconds)
  const mm = Math.floor(t / 60)
  const ss = Math.floor(t % 60)
  const cs = Math.floor((t - Math.floor(t)) * 100)
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

function dataUrlToPng(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:image/png;base64') || comma < 0) {
    const prefix = dataUrl.slice(0, 40)
    throw new ToolError(`capture_frame: the renderer returned a non-PNG frame payload ('${prefix}…').`)
  }
  const buf = Buffer.from(dataUrl.slice(comma + 1), 'base64')
  if (!buf.length) throw new ToolError('capture_frame: the renderer returned an empty frame.')
  return buf
}

function baseNameOf(file: string): string {
  const ext = path.extname(file)
  return path.basename(file, ext)
}

function uniqueFilename(dir: string, prefix: string, ext: string): string {
  for (let i = 0; i < 100; i++) {
    const name = `${prefix}-${randomBytes(4).toString('hex')}.${ext}`
    if (!fs.existsSync(path.join(dir, name))) return name
  }
  throw new ToolError('Could not allocate a unique media filename — retry the import.')
}

function projectMediaDir(): string {
  if (!store.projectPath) {
    throw new ToolError('No project is open — open or create a project first (manage_project).')
  }
  const dir = path.join(store.projectPath, 'media')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function fallbackImportDir(): string {
  const dir = path.join(os.tmpdir(), 'palmier-imports')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

async function probeQuiet(file: string): Promise<MediaProbe | null> {
  try { return await probe(file) } catch { return null }
}

function mediaMissingError(entry: MediaManifestEntry, file: string): ToolError {
  if (entry.generationStatus) {
    return new ToolError(
      `Asset ${entry.id} is ${entry.generationStatus}. Poll get_media and retry once generationStatus clears.`
    )
  }
  return new ToolError(`Media file not on disk: ${path.basename(file)}`)
}

/** Read `args[key]` as an array without coercing its elements. */
function optArray(args: Record<string, unknown>, key: string): unknown[] | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v)) throw new ToolError(`${key}: expected an array.`)
  return v
}

// ---------------------------------------------------------------------------
// folder path helpers — folders are addressed by path, never by id (ToolExecutor+Organize.swift)
// ---------------------------------------------------------------------------

function folderSegments(raw: string, where = 'folder path'): string[] {
  const parts = raw.split('/').map((s) => s.trim()).filter((s) => s.length > 0)
  if (!parts.length) {
    throw new ToolError(`Invalid ${where} '${raw}'. Use segment names joined by '/', e.g. 'B-roll/Sunset'.`)
  }
  return parts
}

function folderPathById(id?: string): string {
  const parts: string[] = []
  let cur: MediaFolder | undefined = id ? store.manifest.folders.find((f) => f.id === id) : undefined
  let guard = 0
  while (cur && guard++ < MAX_FOLDER_DEPTH) {
    parts.unshift(cur.name)
    const parentId: string | undefined = cur.parentFolderId
    cur = parentId ? store.manifest.folders.find((f) => f.id === parentId) : undefined
  }
  return parts.join('/')
}

function childFolderId(name: string, parentId: string | undefined): string | undefined {
  const matches = store.manifest.folders.filter(
    (f) => (f.parentFolderId ?? undefined) === parentId && f.name.toLowerCase() === name.toLowerCase()
  )
  if (matches.length > 1) {
    const exact = matches.find((f) => f.name === name)
    if (exact) return exact.id
    throw new ToolError(`Folder path is ambiguous at '${name}' (${matches.length} matches). Rename one of the duplicates first.`)
  }
  return matches[0]?.id
}

function createFolder(name: string, parentId?: string): string {
  const folder: MediaFolder = { id: newId(ID_PREFIXES.folder), name }
  if (parentId) folder.parentFolderId = parentId
  store.manifest.folders.push(folder)
  return folder.id
}

/** Strict resolve — returns undefined when the path doesn't exist (pre-call library). */
function resolveFolderPath(raw: string, where?: string): string | undefined {
  const parts = folderSegments(raw, where ?? 'folder path')
  let parentId: string | undefined
  for (const part of parts) {
    const id = childFolderId(part, parentId)
    if (id === undefined) return undefined
    parentId = id
  }
  return parentId
}

/** Resolve, creating missing segments. Returns the id plus the full paths it created. */
function resolveOrCreateFolder(raw: string, where = 'folder path'): { id: string | undefined; created: string[] } {
  const parts = folderSegments(raw, where)
  let parentId: string | undefined
  const created: string[] = []
  const walked: string[] = []
  for (const part of parts) {
    walked.push(part)
    const existing = childFolderId(part, parentId)
    if (existing !== undefined) {
      parentId = existing
    } else {
      parentId = createFolder(part, parentId)
      created.push(walked.join('/'))
    }
  }
  return { id: parentId, created }
}

function folderListText(): string {
  const paths = store.manifest.folders.map((f) => folderPathById(f.id)).filter(Boolean)
  paths.sort((a, b) => a.localeCompare(b))
  return paths.length ? paths.join(', ') : '(none yet)'
}

// ---------------------------------------------------------------------------
// entry construction + the get_media asset projection
// ---------------------------------------------------------------------------

function makeEntry(options: {
  name: string
  kind: 'video' | 'audio' | 'image' | 'subtitle'
  source: MediaSource
  probe?: MediaProbe | null
  folderId?: string
  importInput?: MediaImportInput
  generationStatus?: string
  duration?: number
  width?: number
  height?: number
}): MediaManifestEntry {
  const p = options.probe ?? null
  const still = options.kind === 'image' || options.kind === 'subtitle'
  const entry: MediaManifestEntry = {
    id: newId(ID_PREFIXES.asset),
    name: options.name,
    // 'subtitle' is a runtime asset type (see clips.ts / add_captions' subtitleMediaRef) that the
    // shared ClipType union doesn't enumerate — the same cast the original port uses.
    type: options.kind as unknown as ClipType,
    source: options.source,
    duration: options.duration ?? (still ? 0 : (p?.duration ?? 0))
  }
  if (options.folderId) entry.folderId = options.folderId
  if (options.importInput) entry.importInput = options.importInput
  if (options.generationStatus) entry.generationStatus = options.generationStatus
  const width = options.width ?? p?.width
  const height = options.height ?? p?.height
  if (width) entry.sourceWidth = width
  if (height) entry.sourceHeight = height
  if (p?.fps) entry.sourceFPS = p.fps
  if (p?.hasAudio) entry.hasAudio = true
  return entry
}

/** Same keys as `buildMediaView`'s asset rows so one asset never describes itself two ways. */
function assetProjection(entry: MediaManifestEntry): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: entry.id,
    name: entry.name,
    type: entry.type,
    durationSeconds: round3(entry.duration)
  }
  if (entry.sourceWidth) row.width = entry.sourceWidth
  if (entry.sourceHeight) row.height = entry.sourceHeight
  if (entry.sourceFPS) row.fps = round3(entry.sourceFPS)
  if (entry.hasAudio) row.hasAudio = true
  const folder = folderPathById(entry.folderId)
  if (folder) row.folder = folder
  if (entry.generationInput?.prompt) row.prompt = entry.generationInput.prompt
  if (entry.generationStatus) row.generationStatus = entry.generationStatus
  row.path = store.resolveSource(entry)
  return row
}

function baseMeta(entry: MediaManifestEntry, file: string): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    id: entry.id,
    name: entry.name,
    type: entry.type,
    durationSeconds: round3(entry.duration),
    fileName: path.basename(file),
    path: file
  }
  if (entry.generationStatus) meta.generationStatus = entry.generationStatus
  if (entry.sourceWidth) meta.width = entry.sourceWidth
  if (entry.sourceHeight) meta.height = entry.sourceHeight
  if (entry.sourceFPS) meta.fps = round3(entry.sourceFPS)
  if (entry.generationInput?.prompt) meta.prompt = entry.generationInput.prompt
  const folder = folderPathById(entry.folderId)
  if (folder) meta.folder = folder
  return meta
}

// ---------------------------------------------------------------------------
// subtitles
// ---------------------------------------------------------------------------

export interface Cue {
  index: number
  startSeconds: number
  endSeconds: number
  text: string
}

function cueTime(h: string | undefined, m: string, s: string, frac: string): number {
  const hours = h !== undefined ? Number(h) : 0
  const millis = Number(frac.padEnd(3, '0').slice(0, 3))
  return hours * 3600 + Number(m) * 60 + Number(s) + millis / 1000
}

/** SRT + WebVTT → cue list. Handles `HH:MM:SS,mmm`, `MM:SS.mmm` and optional cue ids/headers. */
export function parseSubtitles(content: string): Cue[] {
  const text = content.replace(/^\uFEFF/, '')
  const timing = /(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/
  const cues: Cue[] = []
  for (const block of text.split(/\r?\n\r?\n+/)) {
    const lines = block.split(/\r?\n/)
    if (!lines.length || /^WEBVTT/.test(lines[0].trim())) continue
    const timingIndex = lines.findIndex((line) => timing.test(line))
    if (timingIndex < 0) continue
    const m = timing.exec(lines[timingIndex])
    if (!m) continue
    const startSeconds = cueTime(m[1], m[2], m[3], m[4])
    const endSeconds = cueTime(m[5], m[6], m[7], m[8])
    const body = lines.slice(timingIndex + 1).join('\n').replace(/<[^>]+>/g, '').trim()
    if (!body || !(endSeconds > startSeconds)) continue
    cues.push({ index: cues.length + 1, startSeconds: round3(startSeconds), endSeconds: round3(endSeconds), text: body })
  }
  return cues
}

// ---------------------------------------------------------------------------
// audio waveform (256 RMS buckets straight off ffmpeg's PCM pipe)
// ---------------------------------------------------------------------------

async function waveformPeaks(file: string, buckets = WAVEFORM_BUCKETS): Promise<number[]> {
  const args = ['-v', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-ar', '8000', 'pipe:1']
  const pcm = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    const child = spawn(resolveFfmpeg(), args, { windowsHide: true })
    let stderr = ''
    let settled = false
    const fail = (e: Error) => { if (!settled) { settled = true; reject(e) } }
    child.stdout.on('data', (d: Buffer) => chunks.push(d))
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', (e) => fail(e))
    child.on('close', (code) => {
      if (settled) return
      if (code !== 0) {
        fail(new Error(`waveform decode failed (exit ${code}): ${stderr.slice(0, 300)}`))
        return
      }
      settled = true
      resolve(Buffer.concat(chunks))
    })
  })

  const samples = Math.floor(pcm.length / 2)
  const out: number[] = new Array(buckets).fill(0)
  if (!samples) return out
  const perBucket = Math.max(1, Math.floor(samples / buckets))
  for (let b = 0; b < buckets; b++) {
    const from = b * perBucket
    if (from >= samples) break
    const to = b === buckets - 1 ? samples : Math.min(samples, from + perBucket)
    let sum = 0
    let count = 0
    for (let i = from; i < to; i++) {
      const v = pcm.readInt16LE(i * 2) / 32768
      sum += v * v
      count++
    }
    out[b] = count ? round3(Math.sqrt(sum / count)) : 0
  }
  return out
}

// ---------------------------------------------------------------------------
// inspect_media
// ---------------------------------------------------------------------------

const INSPECT_KEYS = ['mediaRef', 'clipId', 'maxFrames', 'startSeconds', 'endSeconds', 'wordTimestamps', 'overview', 'language']

/** Normalized 0–1 grid the client draws over sampled frames (no canvas library in Node). */
function gridOverlay(): Record<string, unknown> {
  const stops = [0, 0.25, 0.5, 0.75, 1]
  const lines: { x1: number; y1: number; x2: number; y2: number; value: number; axis: string }[] = []
  for (const v of stops) {
    lines.push({ x1: v, y1: 0, x2: v, y2: 1, value: v, axis: v === 0 || v === 1 ? 'edge' : 'x' })
    lines.push({ x1: 0, y1: v, x2: 1, y2: v, value: v, axis: v === 0 || v === 1 ? 'edge' : 'y' })
  }
  return {
    coordinateSpace: 'normalized',
    origin: 'top-left',
    xDirection: 'left-to-right',
    yDirection: 'top-to-bottom',
    lines,
    labels: stops.map((v) => v.toFixed(2)),
    note: 'Coordinates are normalized 0–1 (x left→right, y top→bottom) — draw these lines over each frame before reasoning about positions.'
  }
}

/** Source seconds → project frame for a clip, using the same mapping as set_keyframes' 'seconds' unit. */
function projectFrameForClip(clip: Clip, sourceSeconds: number, fps: number): number {
  return clip.startFrame + (sourceSeconds * fps - clip.trimStartFrame) / Math.max(clip.speed, 0.0001)
}

async function inspectVideo(
  entry: MediaManifestEntry,
  file: string,
  args: Record<string, unknown>,
  clip: Clip | undefined
): Promise<Record<string, unknown>> {
  const duration = entry.duration
  if (!(duration > 0)) throw new ToolError(`Video has zero duration: ${entry.name}`)

  const rawStart = optNumber(args, 'startSeconds')
  const rawEnd = optNumber(args, 'endSeconds')
  const start = Math.max(rawStart ?? 0, 0)
  const end = Math.min(rawEnd ?? duration, duration)
  if ((rawStart !== undefined || rawEnd !== undefined) && !(start < end)) {
    throw new ToolError(`Invalid time range [${start}, ${end}] for media of duration ${round3(duration)}s`)
  }

  const requested = optInt(args, 'maxFrames') ?? DEFAULT_VIDEO_FRAMES
  const frameCount = Math.max(1, Math.min(requested, MAX_VIDEO_FRAMES))
  const wantsOverview = optBool(args, 'overview') ?? false

  const timeline = store.activeTimeline()
  const meta = baseMeta(entry, file)
  meta.hasAudio = entry.hasAudio ?? false
  meta.timeRange = [round3(start), round3(end)]

  const frames: Record<string, unknown>[] = []
  let extracted = 0
  for (let i = 0; i < frameCount; i++) {
    const t = start + (end - start) * (i + 0.5) / frameCount
    let png: Buffer
    try {
      png = await extractFrame(file, t, FRAME_SAMPLE_PIXEL)
    } catch {
      continue
    }
    if (!png.length) continue
    extracted++
    let label = frameLabelAt(t)
    if (clip) {
      const projectFrame = Math.round(projectFrameForClip(clip, t, timeline.fps))
      if (projectFrame < clip.startFrame || projectFrame >= clipEnd(clip)) continue
      label = String(projectFrame)
    }
    frames.push({
      index: frames.length,
      seconds: round3(t),
      frameLabel: label,
      dataUrl: `data:image/png;base64,${png.toString('base64')}`
    })
  }
  if (extracted === 0) throw new ToolError(`Failed to extract frames from ${entry.name}`)

  meta.frames = frames
  meta.frameTimestamps = frames.map((f) => f.seconds)
  meta.gridOverlay = gridOverlay()
  if (entry.hasAudio === true) {
    const language = inspectLanguage(args)
    try {
      const transcript = await transcribeFile(file, language)
      meta.transcription = transcriptionMeta(transcript, {
        mapping: clip ? { clip, fps: timeline.fps } : undefined,
        includeWords: optBool(args, 'wordTimestamps') ?? false,
        window: { start, end }
      })
    } catch (e) {
      // Mirrors the original: video transcription failures surface as `transcriptionError`,
      // never as a fabricated empty transcript.
      meta.transcriptionError = e instanceof Error ? e.message : String(e)
    }
  }
  if (clip) {
    meta.timelineMapping = {
      clipId: clip.id,
      startFrame: clip.startFrame,
      endFrame: clipEnd(clip),
      trimStartFrame: clip.trimStartFrame,
      speed: clip.speed,
      fps: timeline.fps,
      timing: 'projectFrames'
    }
    if (!frames.length) {
      meta.note = 'Every sampled frame fell outside the clip\'s range on the timeline and was dropped.'
    }
  }
  if (wantsOverview) {
    meta.overview = true
    meta.note = 'Storyboard sheet composition is not available in this build — the evenly sampled, timestamped frames above stand in for the overview grid.'
  }
  return meta
}

async function inspectAudio(
  entry: MediaManifestEntry,
  file: string,
  args: Record<string, unknown>,
  clip: Clip | undefined
): Promise<Record<string, unknown>> {
  const rawStart = optNumber(args, 'startSeconds')
  const rawEnd = optNumber(args, 'endSeconds')
  let window: { start: number; end: number } | null = null
  if (rawStart !== undefined || rawEnd !== undefined) {
    const start = Math.max(rawStart ?? 0, 0)
    const end = Math.min(rawEnd ?? entry.duration, entry.duration)
    if (!(start < end)) {
      throw new ToolError(`Invalid time range [${start}, ${end}] for media of duration ${round3(entry.duration)}s`)
    }
    window = { start, end }
  }
  // The original required a transcript to read an audio asset — same here. Async I/O stays
  // before any undo-protected section; a failure is an error, never an invented empty transcript.
  const language = inspectLanguage(args)
  const transcript = await transcribeFile(file, language).catch((e: unknown) => {
    throw new ToolError(`Transcription failed: ${e instanceof Error ? e.message : String(e)}`)
  })
  const peaks = await waveformPeaks(file)
  const meta = baseMeta(entry, file)
  if (window) meta.timeRange = [round3(window.start), round3(window.end)]
  meta.audio = { durationSeconds: round3(entry.duration), waveformPeaks: peaks }
  // Audio reads flatten transcription keys into the top level, exactly like `readAudio`.
  Object.assign(meta, transcriptionMeta(transcript, {
    mapping: clip ? { clip, fps: store.activeTimeline().fps } : undefined,
    includeWords: optBool(args, 'wordTimestamps') ?? false,
    window
  }))
  if (clip) {
    const timeline = store.activeTimeline()
    meta.timelineMapping = {
      clipId: clip.id,
      startFrame: clip.startFrame,
      endFrame: clipEnd(clip),
      trimStartFrame: clip.trimStartFrame,
      speed: clip.speed,
      fps: timeline.fps,
      timing: 'projectFrames'
    }
  }
  return meta
}

async function inspectImage(entry: MediaManifestEntry, file: string): Promise<Record<string, unknown>> {
  let data: Buffer
  try {
    data = fs.readFileSync(file)
  } catch (e) {
    throw new ToolError(`Failed to read image file: ${(e as Error).message}`)
  }
  const mime = IMAGE_MIME[path.extname(file).toLowerCase()] ?? 'image/png'
  const probed = await probeQuiet(file)
  const meta = baseMeta(entry, file)
  if (!entry.sourceWidth && probed?.width) meta.width = probed.width
  if (!entry.sourceHeight && probed?.height) meta.height = probed.height
  if (!entry.sourceFPS && probed?.fps) meta.fps = round3(probed.fps)
  if (probed?.codec) meta.codec = probed.codec
  if (probed) meta.hasAudio = probed.hasAudio
  meta.image = {
    dataUrl: `data:${mime};base64,${data.toString('base64')}`,
    mimeType: mime,
    width: meta.width ?? entry.sourceWidth ?? probed?.width ?? null,
    height: meta.height ?? entry.sourceHeight ?? probed?.height ?? null,
    byteSize: data.length
  }
  return meta
}

function inspectSubtitle(entry: MediaManifestEntry, file: string): Record<string, unknown> {
  let content: string
  try {
    content = fs.readFileSync(file, 'utf8')
  } catch (e) {
    throw new ToolError(`Failed to read subtitle file: ${(e as Error).message}`)
  }
  const cues = parseSubtitles(content)
  const meta = baseMeta(entry, file)
  meta.cueCount = cues.length
  meta.cues = cues.slice(0, SUBTITLE_CUE_LIMIT)
  if (cues.length > SUBTITLE_CUE_LIMIT) {
    meta.note = `Showing the first ${SUBTITLE_CUE_LIMIT} of ${cues.length} cues.`
  }
  return meta
}

export const inspectMedia = async (args: Record<string, unknown>): Promise<ToolOutput> => {
  try {
    validateUnknownKeys(args, INSPECT_KEYS, 'inspect_media')
    const mediaRef = requireString(args, 'mediaRef')
    const entry = store.asset(mediaRef)
    const file = store.resolveSource(entry)
    // validated up front; the STT backend reports itself unavailable in the payload
    optBool(args, 'wordTimestamps')
    optBool(args, 'overview')
    optString(args, 'language')
    optNumber(args, 'startSeconds')
    optNumber(args, 'endSeconds')
    optInt(args, 'maxFrames')

    if (!fs.existsSync(file)) throw mediaMissingError(entry, file)

    let clip: Clip | undefined
    const clipId = optString(args, 'clipId')
    if (clipId) {
      const hit = ops.findClip(store.activeTimeline(), clipId)
      if (!hit) throw new ToolError(`Clip not found: ${clipId}`)
      if (hit.clip.mediaRef !== mediaRef) {
        throw new ToolError(`Clip ${clipId} does not reference mediaRef ${mediaRef} (it references ${hit.clip.mediaRef})`)
      }
      clip = hit.clip
    }

    let payload: Record<string, unknown>
    switch (entry.type as string) {
      case 'video':
        payload = await inspectVideo(entry, file, args, clip)
        break
      case 'audio':
        payload = await inspectAudio(entry, file, args, clip)
        break
      case 'image':
        payload = await inspectImage(entry, file)
        break
      case 'subtitle':
        payload = inspectSubtitle(entry, file)
        break
      default:
        throw new ToolError(`inspect_media: assets of type '${entry.type}' are not media files. Use get_timeline for sequences.`)
    }
    return ok(payload, false)
  } catch (e) {
    return toError(e)
  }
}

// ---------------------------------------------------------------------------
// search_media — lexical search (no embedding model ships in this build)
// ---------------------------------------------------------------------------

function tokenize(query: string): string[] {
  return query.toLowerCase().split(/\s+/).map((t) => t.trim()).filter(Boolean)
}

interface SpokenCandidate {
  entry: MediaManifestEntry
  text: string
  cues: Cue[] | null
}

function spokenTextFor(entry: MediaManifestEntry, file: string): { text: string; cues: Cue[] | null } {
  const direct = (entry as { transcript?: unknown }).transcript
  if (typeof direct === 'string' && direct.trim()) return { text: direct, cues: null }
  if ((entry.type as string) === 'subtitle') {
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile() || stat.size > 10 * 1024 * 1024) return { text: '', cues: null }
      const cues = parseSubtitles(fs.readFileSync(file, 'utf8'))
      return { text: cues.map((c) => c.text).join('\n'), cues }
    } catch {
      return { text: '', cues: null }
    }
  }
  return { text: '', cues: null }
}

function excerptAround(text: string, tokens: string[], radius = 90): string {
  const lower = text.toLowerCase()
  let index = -1
  for (const token of tokens) {
    const at = lower.indexOf(token)
    if (at >= 0 && (index === -1 || at < index)) index = at
  }
  if (index < 0) return text.slice(0, radius * 2).replace(/\s+/g, ' ').trim()
  const from = Math.max(0, index - radius)
  const slice = text.slice(from, index + radius * 2)
  return `${from > 0 ? '…' : ''}${slice.replace(/\s+/g, ' ').trim()}${index + radius * 2 < text.length ? '…' : ''}`
}

export const searchMedia = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['query', 'scope', 'mediaRef', 'limit'], 'search_media')
  const query = requireString(args, 'query').trim()
  if (!query) throw new ToolError('search_media: query is empty')
  const scope = optEnum(args, 'scope', ['visual', 'spoken', 'both'] as const) ?? 'both'
  const limitRaw = optInt(args, 'limit') ?? 10
  const limit = Math.max(1, Math.min(limitRaw, 50))

  let candidates = store.manifest.entries
  const mediaRef = optString(args, 'mediaRef')
  if (mediaRef !== undefined) candidates = [store.asset(mediaRef)]

  const tokens = tokenize(query)
  const lowerQuery = query.toLowerCase()
  const results: Record<string, unknown> = {}

  if (scope !== 'spoken') {
    const visual: Record<string, unknown>[] = []
    for (const entry of candidates) {
      const name = entry.name ?? ''
      const prompt = entry.generationInput?.prompt ?? ''
      const folder = folderPathById(entry.folderId)
      const fields = [name, prompt, folder].filter(Boolean)
      const matched = tokens.filter((t) => fields.some((f) => f.toLowerCase().includes(t)))
      if (!matched.length) continue
      let score = matched.length / Math.max(tokens.length, 1)
      const nameLower = name.toLowerCase()
      if (nameLower.includes(lowerQuery)) score += 1
      if (prompt && prompt.toLowerCase().includes(lowerQuery)) score += 0.5
      if (folder && folder.toLowerCase().includes(lowerQuery)) score += 0.25
      visual.push({
        mediaRef: entry.id,
        name,
        score: round3(score),
        startSeconds: 0,
        endSeconds: round3(entry.duration)
      })
    }
    visual.sort((a, b) => (b.score as number) - (a.score as number))
    results.visual = visual.slice(0, limit)
  }

  // Spoken text (subtitle parse / transcript read) is pulled exactly once per entry and
  // reused by both the match pass below and the index-coverage count at the end.
  const spokenTexts = new Map<string, { text: string; cues: Cue[] | null }>()
  if (scope !== 'visual') {
    for (const entry of candidates) {
      const kind = entry.type as string
      if (kind !== 'video' && kind !== 'audio' && kind !== 'subtitle') continue
      spokenTexts.set(entry.id, spokenTextFor(entry, store.resolveSource(entry)))
    }
  }

  if (scope !== 'visual') {
    const spoken: Record<string, unknown>[] = []
    for (const entry of candidates) {
      const spokenText = spokenTexts.get(entry.id)
      if (!spokenText) continue
      const { text, cues } = spokenText
      if (!text.trim()) continue
      const lower = text.toLowerCase()
      const matched = tokens.filter((t) => lower.includes(t))
      if (!matched.length) continue
      let score = matched.length / Math.max(tokens.length, 1)
      if (lower.includes(lowerQuery)) score += 1
      const hitCue = cues?.find((c) => {
        const cueText = c.text.toLowerCase()
        return matched.some((t) => cueText.includes(t))
      })
      spoken.push({
        mediaRef: entry.id,
        name: entry.name,
        score: round3(score),
        startSeconds: hitCue ? hitCue.startSeconds : 0,
        endSeconds: hitCue ? hitCue.endSeconds : round3(entry.duration),
        ...(hitCue
          ? { text: hitCue.text }
          : { text: excerptAround(text, matched) })
      })
    }
    spoken.sort((a, b) => (b.score as number) - (a.score as number))
    results.spoken = spoken.slice(0, limit)
  }

  // Index coverage — explains what a text search can and cannot see.
  const spokenCandidates = candidates.filter((e) => {
    const kind = e.type as string
    return kind === 'video' || kind === 'audio' || kind === 'subtitle'
  })
  const spokenIndexed = scope === 'visual'
    ? 0
    : [...spokenTexts.values()].filter((s) => s.text.trim().length > 0).length
  const indexableCount = scope === 'spoken' ? spokenCandidates.length : candidates.length
  const indexedCount = scope === 'spoken' ? spokenIndexed : candidates.length

  return ok({
    query,
    scope,
    results,
    index: {
      status: 'ready',
      indexedCount,
      indexableCount,
      engine: 'text',
      transcriptsIndexed: spokenIndexed,
      note:
        'Text index over asset names, generation prompts, folder paths and transcript text ' +
        '(subtitle files and any stored transcript). No embedding model ships in this build, so ' +
        'scores are lexical and uncalibrated — use them for ordering only.'
    }
  })
}

// ---------------------------------------------------------------------------
// import_media
// ---------------------------------------------------------------------------

const IMPORT_KEYS = ['source', 'name', 'folder']
const IMPORT_SOURCE_KEYS = ['url', 'path', 'bytes', 'matte', 'mimeType']

async function importFromPath(resolved: string, providedName: string | undefined, folderArg: string | undefined): Promise<ToolOutput> {
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new ToolError(`File not found: ${resolved}`)
  }

  if (stat.isDirectory()) {
    const found: { abs: string; relDirs: string[] }[] = []
    scanDirectory(resolved, [], found, 0)
    if (!found.length) throw new ToolError(`No supported media found in folder: ${resolved}`)
    const probes: (MediaProbe | null)[] = []
    for (const file of found) probes.push(await probeQuiet(file.abs))

    const summary = store.perform('Import Media', () => {
      const dest = folderArg !== undefined ? resolveOrCreateFolder(folderArg) : undefined
      const destId = dest?.id
      let folderCount = dest?.created.length ?? 0
      const cache = new Map<string, string>()
      const parentFor = (relDirs: string[]): string | undefined => {
        let parent = destId
        const walked: string[] = []
        for (const segment of relDirs) {
          walked.push(segment)
          const key = walked.join('/')
          const cached = cache.get(key)
          if (cached !== undefined) { parent = cached; continue }
          let id = childFolderId(segment, parent)
          if (id === undefined) { id = createFolder(segment, parent); folderCount++ }
          cache.set(key, id)
          parent = id
        }
        return parent
      }
      const assets: Record<string, unknown>[] = []
      found.forEach((file, i) => {
        const kind = kindForExtension(path.extname(file.abs).toLowerCase())
        if (!kind) return
        const entry = makeEntry({
          name: baseNameOf(file.abs) || path.basename(file.abs),
          kind,
          source: { external: { absolutePath: file.abs } },
          probe: probes[i],
          folderId: parentFor(file.relDirs),
          importInput: { sourcePath: file.abs, createdAt: appleNow() }
        })
        store.manifest.entries.push(entry)
        assets.push(assetProjection(entry))
      })
      return { imported: assets.length, folders: folderCount, assets }
    })

    if (!summary.imported) throw new ToolError(`No supported media found in folder: ${resolved}`)
    return ok({
      status: 'ready',
      imported: summary.imported,
      folders: summary.folders,
      assets: summary.assets,
      note: `Imported from '${path.basename(resolved)}', mirroring its structure as folders. See get_media.`
    })
  }

  const ext = path.extname(resolved).toLowerCase()
  const kind = kindForExtension(ext)
  if (!kind) {
    throw new ToolError(`Unsupported file extension '${ext || '(none)'}'. ${supportedExtensionsMessage()}`)
  }
  const probed = await probeQuiet(resolved)
  const name = providedName || baseNameOf(resolved) || 'Imported asset'

  const entry = store.perform('Import Media', () => {
    const dest = folderArg !== undefined ? resolveOrCreateFolder(folderArg) : undefined
    const created = makeEntry({
      name,
      kind,
      source: { external: { absolutePath: resolved } },
      probe: probed,
      folderId: dest?.id,
      importInput: { sourcePath: resolved, createdAt: appleNow() }
    })
    store.manifest.entries.push(created)
    return created
  })

  return ok({ status: 'ready', mediaRef: entry.id, name: entry.name, type: entry.type, asset: assetProjection(entry) })
}

function scanDirectory(dir: string, relDirs: string[], out: { abs: string; relDirs: string[] }[], depth: number): void {
  if (depth > MAX_SCAN_DEPTH) return
  let items: fs.Dirent[]
  try {
    items = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  items.sort((a, b) => a.name.localeCompare(b.name))
  for (const item of items) {
    if (item.name.startsWith('.')) continue
    const abs = path.join(dir, item.name)
    if (item.isDirectory()) {
      scanDirectory(abs, [...relDirs, item.name], out, depth + 1)
      continue
    }
    if (!item.isFile()) continue
    if (!kindForExtension(path.extname(item.name).toLowerCase())) continue
    out.push({ abs, relDirs })
  }
}

async function importFromBytes(base64: string, mimeType: string, providedName: string | undefined, folderArg: string | undefined): Promise<ToolOutput> {
  const ext = extForMime(mimeType)
  const cleaned = base64.replace(/\s+/g, '')
  if (!cleaned.length) throw new ToolError('source.bytes is not valid non-empty base64 data.')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ToolError('source.bytes is not valid base64 data. Encode the file as standard base64 (A–Z a–z 0–9 + / with = padding).')
  }
  const data = Buffer.from(cleaned, 'base64')
  if (!data.length) throw new ToolError('source.bytes is not valid non-empty base64 data.')
  if (data.length > MAX_BYTES_IMPORT) {
    const mb = Math.round(data.length / (1024 * 1024))
    throw new ToolError(
      `source.bytes is too large (${mb} MB decoded; the limit is ${MAX_BYTES_IMPORT / (1024 * 1024)} MB). ` +
      'Use source.url or source.path for larger files.'
    )
  }
  const kind = kindForExtension(`.${ext}`)
  if (!kind) throw new ToolError(`Unsupported mimeType '${mimeType}'. ${supportedExtensionsMessage()}`)

  const useProject = !!store.projectPath
  const dir = useProject ? projectMediaDir() : fallbackImportDir()
  const filename = uniqueFilename(dir, 'imported', ext)
  const abs = path.join(dir, filename)
  try {
    fs.writeFileSync(abs, data)
  } catch (e) {
    throw new ToolError(`Failed to write bytes to disk: ${(e as Error).message}`)
  }
  const probed = await probeQuiet(abs)
  const source: MediaSource = useProject
    ? { project: { relativePath: `media/${filename}` } }
    : { external: { absolutePath: abs } }
  const name = providedName || 'Imported asset'

  const entry = store.perform('Import Media', () => {
    const dest = folderArg !== undefined ? resolveOrCreateFolder(folderArg) : undefined
    const created = makeEntry({
      name, kind, source, probe: probed, folderId: dest?.id,
      importInput: { sourcePath: abs, createdAt: appleNow() }
    })
    store.manifest.entries.push(created)
    return created
  })

  return ok({ status: 'ready', mediaRef: entry.id, name: entry.name, type: entry.type, asset: assetProjection(entry) })
}

async function importMatte(matte: Record<string, unknown>, providedName: string | undefined, folderArg: string | undefined): Promise<ToolOutput> {
  validateUnknownKeys(matte, ['hex', 'aspectRatio'], 'source.matte')
  const hexRaw = optString(matte, 'hex')?.trim()
  if (!hexRaw) throw new ToolError("source.matte requires 'hex'.")
  const rgba = parseColor(hexRaw, 'source.matte.hex')
  const aspect = optEnum(matte, 'aspectRatio', MATTE_ASPECTS) ?? 'Project'

  const timeline = store.activeTimeline()
  let width: number
  let height: number
  if (aspect === 'Project') {
    width = evenSize(timeline.width)
    height = evenSize(timeline.height)
  } else {
    const ratio = parseAspectRatio(aspect)
    if (!ratio) throw new ToolError(`source.matte: unknown aspectRatio '${aspect}'. Use one of ${MATTE_ASPECTS.join(', ')}.`)
    const shortEdge = evenSize(Math.min(timeline.width, timeline.height))
    if (ratio.w >= ratio.h) {
      width = evenSize(shortEdge * ratio.w / ratio.h)
      height = shortEdge
    } else {
      width = shortEdge
      height = evenSize(shortEdge * ratio.h / ratio.w)
    }
  }

  const dir = projectMediaDir()
  const filename = uniqueFilename(dir, 'matte', 'png')
  const abs = path.join(dir, filename)
  const color = colorToHex(rgba).replace('#', '')
  try {
    await runFfmpeg([
      '-f', 'lavfi',
      '-i', `color=c=0x${color}:s=${width}x${height}`,
      '-frames:v', '1',
      '-pix_fmt', 'rgb24',
      abs
    ])
  } catch (e) {
    throw new ToolError(`Couldn't render matte image: ${(e as Error).message}`)
  }

  const name = providedName || 'Imported asset'
  const entry = store.perform('Import Media', () => {
    const dest = folderArg !== undefined ? resolveOrCreateFolder(folderArg) : undefined
    const created = makeEntry({
      name, kind: 'image',
      source: { project: { relativePath: `media/${filename}` } },
      duration: 0, width, height,
      folderId: dest?.id,
      importInput: { sourcePath: abs, createdAt: appleNow() }
    })
    store.manifest.entries.push(created)
    return created
  })

  return ok({ status: 'ready', mediaRef: entry.id, name: entry.name, type: entry.type, asset: assetProjection(entry) })
}

// ---------------------------------------------------------------------------
// URL download (https only, redirects, .part → rename, inline ≤32 MB / background above)
// ---------------------------------------------------------------------------

function openDownload(url: URL, redirectsLeft: number): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (e: unknown) => {
      if (settled) return
      settled = true
      reject(e instanceof Error ? e : new Error(String(e)))
    }
    const req = https.get(url, { timeout: DOWNLOAD_TIMEOUT_MS, headers: { 'user-agent': 'Palmier-Pro/1.0' } }, (res) => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400) {
        res.resume()
        const location = res.headers.location
        if (!location) { fail(new ToolError('source.url: redirect response had no Location header.')); return }
        if (redirectsLeft <= 0) { fail(new ToolError('source.url: too many redirects.')); return }
        let next: URL
        try {
          next = new URL(location, url)
        } catch {
          fail(new ToolError(`source.url: invalid redirect target '${location}'.`))
          return
        }
        if (next.protocol !== 'https:') {
          fail(new ToolError('source.url: redirect left https — only https downloads are allowed.'))
          return
        }
        if (next.username || next.password) {
          fail(new ToolError('source.url: redirect must not embed credentials.'))
          return
        }
        openDownload(next, redirectsLeft - 1).then(resolve, fail)
        return
      }
      if (status < 200 || status >= 300) {
        res.resume()
        fail(new ToolError(`source.url: server returned HTTP ${status}.`))
        return
      }
      settled = true
      resolve(res)
    })
    req.on('timeout', () => req.destroy(new ToolError('source.url: connection timed out.')))
    req.on('error', fail)
  })
}

interface DownloadStream {
  done: Promise<number>
  crossed: Promise<void>
}

function streamToFile(res: IncomingMessage, dest: string, maxBytes: number, thresholdBytes: number): DownloadStream {
  let crossedResolve: () => void = () => {}
  const crossed = new Promise<void>((resolve) => { crossedResolve = resolve })
  const done = new Promise<number>((resolve, reject) => {
    const out = fs.createWriteStream(dest)
    let total = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const settleError = (error: Error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { res.destroy() } catch { /* ignore */ }
      try { out.destroy() } catch { /* ignore */ }
      try { fs.unlinkSync(dest) } catch { /* ignore */ }
      reject(error)
    }
    timer = setTimeout(
      () => settleError(new ToolError('source.url: download timed out after 10 minutes.')),
      DOWNLOAD_TIMEOUT_MS
    )
    res.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        settleError(new ToolError(`source.url: download exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB import limit.`))
        return
      }
      if (total > thresholdBytes) crossedResolve()
    })
    res.on('error', (e) => settleError(e instanceof Error ? e : new Error(String(e))))
    res.on('aborted', () => settleError(new ToolError('source.url: download aborted by the server.')))
    out.on('error', (e) => settleError(e))
    out.on('finish', () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(total)
    })
    res.pipe(out)
  })
  return { done, crossed }
}

async function importFromUrl(
  urlStr: string,
  mimeOverride: string | undefined,
  providedName: string | undefined,
  folderArg: string | undefined
): Promise<ToolOutput> {
  let url: URL
  try {
    url = new URL(urlStr)
  } catch {
    throw new ToolError('source.url is not a valid URL')
  }
  if (url.protocol !== 'https:') throw new ToolError('source.url must use https')
  if (url.username || url.password) throw new ToolError('source.url must not embed credentials')
  if (!url.hostname) throw new ToolError('source.url has no host')

  let ext: string
  if (mimeOverride !== undefined) {
    ext = extForMime(mimeOverride)
  } else {
    const raw = path.extname(url.pathname).toLowerCase()
    if (!raw || !kindForExtension(raw)) {
      const shown = raw ? `'${raw}'` : '(none)'
      throw new ToolError(
        `Cannot infer media type from URL extension ${shown}. Set source.mimeType to disambiguate (e.g. 'video/mp4', 'image/png').`
      )
    }
    ext = raw.slice(1)
  }
  const kind = kindForExtension(`.${ext}`)
  if (!kind) throw new ToolError(`Unsupported file extension '.${ext}'. ${supportedExtensionsMessage()}`)

  if (!store.projectPath) throw new ToolError('No project is open; cannot import from URL')
  const dir = projectMediaDir()
  const filename = uniqueFilename(dir, 'imported', ext)
  const partPath = path.join(dir, `${filename}.part`)
  const finalPath = path.join(dir, filename)

  let stem = ''
  try {
    stem = decodeURIComponent(baseNameOf(url.pathname))
  } catch {
    stem = baseNameOf(url.pathname)
  }
  const name = providedName || stem || 'Imported asset'

  const res = await openDownload(url, MAX_DOWNLOAD_REDIRECTS)
  const contentLength = Number(res.headers['content-length'] ?? NaN)
  const hasLength = Number.isFinite(contentLength)
  if (hasLength && contentLength > MAX_DOWNLOAD_BYTES) {
    res.destroy()
    throw new ToolError(`source.url: ${Math.round(contentLength / (1024 * 1024))} MB exceeds the 1 GB import limit. Use a smaller file.`)
  }

  const stream = streamToFile(res, partPath, MAX_DOWNLOAD_BYTES, MAX_INLINE_DOWNLOAD_BYTES)
  // Nothing is awaiting this promise until (at best) the tick after `Promise.race`
  // below, so swallow failures here to keep Node from flagging an unhandled rejection
  // for a download that simply gets abandoned.
  stream.done.catch(() => undefined)

  /**
   * Promote `.part` → final file and probe it. Deliberately does NOT touch the store:
   * the inline path creates its entry through `perform`, the background path updates
   * the placeholder that already exists, so neither can end up with two rows.
   */
  const finalizeFile = async (bytes: number): Promise<MediaProbe | null> => {
    if (!bytes) throw new ToolError('source.url: the server returned an empty body.')
    fs.renameSync(partPath, finalPath)
    return probeQuiet(finalPath)
  }

  const willBackground = hasLength && contentLength > MAX_INLINE_DOWNLOAD_BYTES
  const phase = willBackground
    ? 'over'
    : await Promise.race([
        stream.done.then(() => 'done' as const),
        stream.crossed.then(() => 'over' as const)
      ])

  if (phase === 'done') {
    const probed = await finalizeFile(await stream.done)
    const entry = store.perform('Import Media', () => {
      const dest = folderArg !== undefined ? resolveOrCreateFolder(folderArg) : undefined
      const created = makeEntry({
        name, kind,
        source: { project: { relativePath: `media/${filename}` } },
        probe: probed,
        folderId: dest?.id,
        importInput: { sourceURL: url.toString(), createdAt: appleNow() }
      })
      store.manifest.entries.push(created)
      return created
    })
    return ok({ status: 'ready', mediaRef: entry.id, name: entry.name, type: entry.type, asset: assetProjection(entry) })
  }

  // Over the inline threshold — register a placeholder now and finish in the background.
  const placeholder = store.perform('Import Media', () => {
    const dest = folderArg !== undefined ? resolveOrCreateFolder(folderArg) : undefined
    const entry = makeEntry({
      name, kind,
      source: { project: { relativePath: `media/${filename}` } },
      duration: 0,
      folderId: dest?.id,
      importInput: { sourceURL: url.toString(), createdAt: appleNow() },
      generationStatus: 'downloading'
    })
    store.manifest.entries.push(entry)
    return entry
  })

  stream.done
    .then((bytes) => finalizeFile(bytes))
    .then((probed) => {
      store.mutate(() => {
        const current = store.manifest.entries.find((e) => e.id === placeholder.id)
        if (!current) return
        if (kind === 'video' || kind === 'audio') current.duration = probed?.duration ?? 0
        if (probed?.width) current.sourceWidth = probed.width
        if (probed?.height) current.sourceHeight = probed.height
        if (probed?.fps) current.sourceFPS = probed.fps
        if (probed?.hasAudio) current.hasAudio = true
        current.generationStatus = undefined
      })
    })
    .catch((e: unknown) => {
      const message = e instanceof Error ? e.message : String(e)
      try {
        store.mutate(() => {
          const current = store.manifest.entries.find((x) => x.id === placeholder.id)
          if (current) current.generationStatus = `failed: ${message}`
        })
      } catch { /* store may be closed by then */ }
    })

  return ok({
    status: 'downloading',
    mediaRef: placeholder.id,
    name: placeholder.name,
    type: placeholder.type,
    asset: assetProjection(placeholder),
    note: `Downloading in the background (over ${MAX_INLINE_DOWNLOAD_BYTES / (1024 * 1024)} MB). Poll get_media with ids:["${placeholder.id}"] until generationStatus clears.`
  })
}

export const importMedia = async (args: Record<string, unknown>): Promise<ToolOutput> => {
  try {
    validateUnknownKeys(args, IMPORT_KEYS, 'import_media')
    const source = optObject(args, 'source')
    if (!source) throw new ToolError("Missing required argument: source")
    validateUnknownKeys(source, IMPORT_SOURCE_KEYS, 'source')

    const urlStr = optString(source, 'url')
    const pathStr = optString(source, 'path')
    const bytesStr = optString(source, 'bytes')
    const mimeType = optString(source, 'mimeType')
    const matteRaw = source.matte
    if (matteRaw !== undefined && matteRaw !== null && (typeof matteRaw !== 'object' || Array.isArray(matteRaw))) {
      throw new ToolError('source.matte: expected an object.')
    }
    const matte = matteRaw !== undefined && matteRaw !== null && typeof matteRaw === 'object' && !Array.isArray(matteRaw)
      ? matteRaw as Record<string, unknown>
      : undefined

    const setCount = [urlStr, pathStr, bytesStr].filter((v) => v !== undefined && v !== '').length + (matte ? 1 : 0)
    if (setCount !== 1) {
      throw new ToolError(`source must set exactly one of 'url', 'path', 'bytes', or 'matte' (got ${setCount})`)
    }
    if (bytesStr !== undefined && bytesStr !== '' && !mimeType) {
      throw new ToolError('source.mimeType is required when source.bytes is set')
    }

    let providedName = optString(args, 'name')
    if (providedName !== undefined) {
      providedName = providedName.trim()
      if (!providedName) providedName = undefined
    }
    const folderArg = optString(args, 'folder')
    if (folderArg !== undefined) folderSegments(folderArg, 'folder')

    if (pathStr !== undefined && pathStr !== '') {
      return await importFromPath(path.resolve(pathStr), providedName, folderArg)
    }
    if (bytesStr !== undefined && bytesStr !== '') {
      return await importFromBytes(bytesStr, mimeType as string, providedName, folderArg)
    }
    if (matte) {
      return await importMatte(matte, providedName, folderArg)
    }
    return await importFromUrl(urlStr as string, mimeType, providedName, folderArg)
  } catch (e) {
    return toError(e)
  }
}

// ---------------------------------------------------------------------------
// capture_frame
// ---------------------------------------------------------------------------

const CAPTURE_KEYS = ['timelineFrame', 'mediaRef', 'sourceSeconds', 'name']

export const captureFrame = async (args: Record<string, unknown>): Promise<ToolOutput> => {
  try {
    validateUnknownKeys(args, CAPTURE_KEYS, 'capture_frame')
    const timelineFrame = optInt(args, 'timelineFrame')
    const mediaRef = optString(args, 'mediaRef')
    const sourceSeconds = optNumber(args, 'sourceSeconds')
    const usesTimeline = timelineFrame !== undefined
    const usesMedia = mediaRef !== undefined || sourceSeconds !== undefined
    if (usesTimeline === usesMedia) {
      throw new ToolError('Provide exactly one capture mode: timelineFrame, or mediaRef (optionally with sourceSeconds).')
    }
    if (sourceSeconds !== undefined && mediaRef === undefined) {
      throw new ToolError('sourceSeconds requires mediaRef.')
    }
    if (typeof args.name === 'string') {
      if (!args.name.trim()) throw new ToolError('name must not be empty.')
      if (args.name.trim().length > CAPTURE_NAME_LIMIT) {
        throw new ToolError(`name must be ${CAPTURE_NAME_LIMIT} characters or fewer.`)
      }
    }
    const name = optString(args, 'name')?.trim()

    if (usesTimeline) {
      const timeline = store.activeTimeline()
      const frame = Math.max(0, Math.min(timelineFrame as number, ops.timelineEnd(timeline)))
      let dataUrl: string
      try {
        dataUrl = await renderTimelineFrame({ timelineId: timeline.id, frame, grid: false })
      } catch (e) {
        throw new ToolError(`capture_frame: ${(e as Error).message || String(e)}`)
      }
      const png = dataUrlToPng(dataUrl)
      const dims = pngDimensions(png)
      const width = dims?.width ?? timeline.width
      const height = dims?.height ?? timeline.height
      const finalName = name || `Timeline frame ${frame}`

      const entry = store.perform('Capture Frame', () => {
        const useProject = !!store.projectPath
        const dir = useProject ? projectMediaDir() : fallbackImportDir()
        const filename = uniqueFilename(dir, 'frame', 'png')
        fs.writeFileSync(path.join(dir, filename), png)
        const source: MediaSource = useProject
          ? { project: { relativePath: `media/${filename}` } }
          : { external: { absolutePath: path.join(dir, filename) } }
        const created = makeEntry({
          name: finalName, kind: 'image', source,
          duration: 0, width, height,
          importInput: { sourcePath: path.join(dir, filename), createdAt: appleNow() }
        })
        store.manifest.entries.push(created)
        return created
      })

      return ok({
        status: 'ready',
        mediaRef: entry.id,
        name: entry.name,
        path: store.resolveSource(entry),
        width,
        height,
        mimeType: 'image/png',
        capturedFrom: { timelineFrame: frame, timelineId: timeline.id }
      })
    }

    const entry = store.asset(mediaRef as string)
    const kind = entry.type as string
    if (kind !== 'video' && kind !== 'image') {
      throw new ToolError(`capture_frame: mediaRef must be a video or image asset (got '${kind}').`)
    }
    const file = store.resolveSource(entry)
    if (!fs.existsSync(file)) throw mediaMissingError(entry, file)

    let seconds = sourceSeconds ?? 0
    if (seconds < 0) seconds = 0
    let actual = seconds
    if (entry.duration > 0 && seconds >= entry.duration) {
      actual = Math.max(0, entry.duration - 0.04)
    }

    let png: Buffer
    try {
      png = await extractFrame(file, actual, entry.sourceWidth ?? 3840)
    } catch (e) {
      throw new ToolError(`capture_frame: ${(e as Error).message || String(e)}`)
    }
    const dims = pngDimensions(png)
    const width = dims?.width ?? entry.sourceWidth ?? 0
    const height = dims?.height ?? entry.sourceHeight ?? 0
    const finalName = name || `${entry.name} frame`

    const created = store.perform('Capture Frame', () => {
      const useProject = !!store.projectPath
      const dir = useProject ? projectMediaDir() : fallbackImportDir()
      const filename = uniqueFilename(dir, 'frame', 'png')
      fs.writeFileSync(path.join(dir, filename), png)
      const source: MediaSource = useProject
        ? { project: { relativePath: `media/${filename}` } }
        : { external: { absolutePath: path.join(dir, filename) } }
      const asset = makeEntry({
        name: finalName, kind: 'image', source,
        duration: 0, width: width || undefined, height: height || undefined,
        importInput: { sourcePath: path.join(dir, filename), createdAt: appleNow() }
      })
      store.manifest.entries.push(asset)
      return asset
    })

    return ok({
      status: 'ready',
      mediaRef: created.id,
      name: created.name,
      path: store.resolveSource(created),
      width,
      height,
      mimeType: 'image/png',
      capturedFrom: { mediaRef: entry.id, sourceSeconds: round3(actual), requestedSeconds: round3(sourceSeconds ?? 0) }
    })
  } catch (e) {
    return toError(e)
  }
}

// ---------------------------------------------------------------------------
// organize_media
// ---------------------------------------------------------------------------

type LibItem =
  | { kind: 'asset'; id: string }
  | { kind: 'timeline'; id: string }
  | { kind: 'folder'; id: string; path: string }

function libraryItem(ref: string, where: string): LibItem {
  if (store.manifest.entries.some((e) => e.id === ref)) return { kind: 'asset', id: ref }
  if (store.doc.timelines.some((t) => t.id === ref)) return { kind: 'timeline', id: ref }
  const folderId = resolveFolderPath(ref, where)
  if (folderId !== undefined) return { kind: 'folder', id: folderId, path: ref }
  throw new ToolError(`${where}: '${ref}' is not an asset id, timeline id, or folder path. Folders: ${folderListText()}`)
}

function totalClipCount(): number {
  return store.doc.timelines.reduce(
    (sum, timeline) => sum + timeline.tracks.reduce((s, track) => s + track.clips.length, 0),
    0
  )
}

function subtreeOf(roots: Set<string>): Set<string> {
  const out = new Set<string>()
  const walk = (id: string) => {
    if (out.has(id)) return
    out.add(id)
    for (const folder of store.manifest.folders) {
      if ((folder.parentFolderId ?? undefined) === id) walk(folder.id)
    }
  }
  for (const root of roots) walk(root)
  return out
}

export const organizeMedia = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['createFolders', 'moves', 'renames', 'deletes'], 'organize_media')

  const createPaths = (optStringArray(args, 'createFolders') ?? []).map((p) => p.trim())
  for (const p of createPaths) folderSegments(p, 'createFolders entry')

  const moveRaw = optArray(args, 'moves')
  if (moveRaw !== undefined && !moveRaw.length) throw new ToolError("'moves' must be a non-empty array")
  const moves = (moveRaw ?? []).map((raw, index) => {
    const where = `moves[${index}]`
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ToolError(`${where} must be an object`)
    }
    const entry = raw as Record<string, unknown>
    validateUnknownKeys(entry, ['items', 'into'], where)
    const refs = optStringArray(entry, 'items') ?? []
    if (!refs.length) throw new ToolError(`${where}: items is required`)
    const into = optString(entry, 'into')
    const items = refs.map((ref, j) => libraryItem(ref, `${where}.items[${j}]`))
    if (into !== undefined) {
      const intoSegments = folderSegments(into, `${where}.into`).map((s) => s.toLowerCase())
      for (const item of items) {
        if (item.kind !== 'folder') continue
        const current = (folderPathById(item.id) || item.path).split('/').map((s) => s.trim().toLowerCase())
        if (intoSegments.length >= current.length && current.every((s, i) => intoSegments[i] === s)) {
          throw new ToolError(`Can't move folder '${item.path}' into itself or its own subfolder.`)
        }
      }
    }
    return { items, ...(into !== undefined ? { into } : {}) }
  })

  const renameRaw = optArray(args, 'renames')
  if (renameRaw !== undefined && !renameRaw.length) throw new ToolError("'renames' must be a non-empty array")
  const renames = (renameRaw ?? []).map((raw, index) => {
    const where = `renames[${index}]`
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ToolError(`${where} must be an object`)
    }
    const entry = raw as Record<string, unknown>
    validateUnknownKeys(entry, ['item', 'name'], where)
    const ref = requireString(entry, 'item')
    const name = requireString(entry, 'name').trim()
    if (!name) throw new ToolError(`${where}: name must not be empty.`)
    const item = libraryItem(ref, where)
    if (item.kind === 'folder' && name.includes('/')) {
      throw new ToolError(`${where}: renaming never moves — '${name}' must be a leaf name without '/'.`)
    }
    return { item, name }
  })

  const deleteRaw = optStringArray(args, 'deletes') ?? []
  const deletes = deleteRaw.map((ref, index) => libraryItem(ref, `deletes[${index}]`))

  if (!createPaths.length && !moves.length && !renames.length && !deletes.length) {
    throw new ToolError('Nothing to do — pass at least one of createFolders, moves, renames, deletes.')
  }

  const assetDeletes = new Set<string>()
  const folderDeletes = new Set<string>()
  const timelineDeletes = new Set<string>()
  for (const item of deletes) {
    if (item.kind === 'asset') assetDeletes.add(item.id)
    else if (item.kind === 'timeline') timelineDeletes.add(item.id)
    else folderDeletes.add(item.id)
  }
  if (timelineDeletes.size >= store.doc.timelines.length) {
    throw new ToolError("Can't delete every timeline — the project needs at least one.")
  }

  const activeBefore = store.doc.activeTimelineId

  const payload = store.perform('Organize Media', () => {
    const createdFolders: string[] = []
    let moved = 0
    let clipsRemoved = 0
    const warnings: string[] = []

    // 1. folders
    for (const p of createPaths) createdFolders.push(...resolveOrCreateFolder(p).created)

    // 2. moves — destinations may name folders created in this same call
    for (const move of moves) {
      let destination: string | undefined
      if (move.into !== undefined) {
        const resolved = resolveOrCreateFolder(move.into)
        destination = resolved.id
        createdFolders.push(...resolved.created)
      }
      for (const item of move.items) {
        if (item.kind === 'asset') {
          const entry = store.manifest.entries.find((e) => e.id === item.id)
          if (entry) {
            if (destination) entry.folderId = destination
            else delete entry.folderId
          }
        } else if (item.kind === 'timeline') {
          const timeline = store.doc.timelines.find((t) => t.id === item.id)
          if (timeline) {
            if (destination) timeline.folderId = destination
            else delete timeline.folderId
          }
        } else {
          const folder = store.manifest.folders.find((f) => f.id === item.id)
          if (folder) {
            if (destination) folder.parentFolderId = destination
            else delete folder.parentFolderId
          }
        }
        moved++
      }
    }

    // 3. renames — never move
    for (const rename of renames) {
      if (rename.item.kind === 'asset') {
        const entry = store.manifest.entries.find((e) => e.id === rename.item.id)
        if (entry) entry.name = rename.name
      } else if (rename.item.kind === 'timeline') {
        const timeline = store.doc.timelines.find((t) => t.id === rename.item.id)
        if (timeline) timeline.name = rename.name
      } else {
        const folder = store.manifest.folders.find((f) => f.id === rename.item.id)
        if (folder) folder.name = rename.name
      }
    }

    // 4. deletes — assets first, then folders (recursively), timelines last so the clip
    //    diff below only counts media clips (the original's ordering).
    const clipsBefore = totalClipCount()
    const removeClipsFor = (refs: Set<string>) => {
      if (!refs.size) return
      for (const timeline of store.doc.timelines) {
        for (const track of timeline.tracks) {
          track.clips = track.clips.filter((clip) => !refs.has(clip.mediaRef))
        }
      }
    }

    let deletedAssets = 0
    if (assetDeletes.size) {
      store.manifest.entries = store.manifest.entries.filter((e) => !assetDeletes.has(e.id))
      removeClipsFor(assetDeletes)
      deletedAssets = assetDeletes.size
    }

    let deletedFolders = 0
    let relocatedTimelines = 0
    if (folderDeletes.size) {
      const subtree = subtreeOf(folderDeletes)
      const insideAssets = new Set(
        store.manifest.entries
          .filter((e) => e.folderId && subtree.has(e.folderId))
          .map((e) => e.id)
      )
      if (insideAssets.size) {
        store.manifest.entries = store.manifest.entries.filter((e) => !insideAssets.has(e.id))
        removeClipsFor(insideAssets)
        deletedAssets += insideAssets.size
      }
      for (const timeline of store.doc.timelines) {
        if (timeline.folderId && subtree.has(timeline.folderId)) {
          delete timeline.folderId
          relocatedTimelines++
        }
      }
      store.manifest.folders = store.manifest.folders.filter((f) => !subtree.has(f.id))
      deletedFolders = subtree.size
    }

    clipsRemoved = clipsBefore - totalClipCount()

    let deletedTimelines = 0
    if (timelineDeletes.size) {
      store.doc.timelines = store.doc.timelines.filter((t) => !timelineDeletes.has(t.id))
      if (store.doc.openTimelineIds) {
        store.doc.openTimelineIds = store.doc.openTimelineIds.filter((id) => !timelineDeletes.has(id))
      }
      if (store.doc.viewStates) {
        for (const id of timelineDeletes) delete store.doc.viewStates[id]
      }
      deletedTimelines = timelineDeletes.size
    }

    if (activeBefore && timelineDeletes.has(activeBefore)) {
      store.doc.activeTimelineId = store.doc.timelines[0]?.id
    }
    // `applyProjectFile`'s tab rule, applied live: the list can't keep ids that are gone,
    // and the tab the project lands on is always an open one.
    if (store.doc.openTimelineIds) {
      const open = store.doc.openTimelineIds.filter((id) => store.doc.timelines.some((t) => t.id === id))
      const active = store.doc.activeTimelineId
      if (active && !open.includes(active)) open.push(active)
      store.doc.openTimelineIds = open
    }

    if (relocatedTimelines) {
      warnings.push(`${relocatedTimelines} timeline(s) inside deleted folders moved to the project root.`)
    }
    const nestRefs = store.doc.timelines.reduce(
      (sum, timeline) => sum + timeline.tracks.reduce(
        (s, track) => s + track.clips.filter((clip) => timelineDeletes.has(clip.mediaRef)).length,
        0
      ),
      0
    )
    if (nestRefs) {
      warnings.push(`${nestRefs} nest clip(s) still reference deleted timeline(s) and will render black.`)
    }
    if (activeBefore && store.doc.activeTimelineId !== activeBefore) {
      warnings.push('Active timeline changed — re-read get_timeline.')
    }

    return {
      createdFolders,
      moved,
      renamed: renames.length,
      deleted: { assets: deletedAssets, folders: deletedFolders, timelines: deletedTimelines },
      clipsRemoved,
      warnings
    }
  })

  return ok(payload)
}
