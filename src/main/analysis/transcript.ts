/**
 * Speech-to-text — the portable replacement for Apple's on-device
 * SpeechAnalyzer + `TranscriptCache` (macOS-only CoreML/ANE stack).
 *
 * Runs whisper-tiny ONNX through `@huggingface/transformers`
 * (onnxruntime-node, CPU EP) with `return_timestamps: 'word'`, which derives
 * per-word boundaries from the decoder's cross-attention alignment — the same
 * word-level contract `remove_words` and `get_transcript` need.
 *
 * Deviation from the original (documented in README):
 *  - the model (`Xenova/whisper-tiny.en` for English, `Xenova/whisper-tiny`
 *    multilingual otherwise, both ~40 MB q8) downloads from the Hugging Face
 *    hub on first use and is cached under `storageDir()/models`; from then on
 *    transcription is fully offline;
 *  - results are cached per file (memory + `storageDir()/transcripts/*.json`),
 *    mirroring `TranscriptCache`'s reuse across tool calls.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash } from 'crypto'
import { pipeline, env } from '@huggingface/transformers'
import { runFfmpeg } from '../ffmpeg'
import { storageDir } from '../store'

// ---------------------------------------------------------------------------
// types
// ---------------------------------------------------------------------------

/** One recognized word, in SOURCE seconds of the media file. */
export interface SourceWord {
  text: string
  start: number
  end: number
}

export interface FileTranscript {
  text: string
  words: SourceWord[]
  /** ISO 639-1 code the model ran with, or null when the multilingual model auto-detected (unreported). */
  language: string | null
}

// ---------------------------------------------------------------------------
// languages (whisper's ISO 639-1 set)
// ---------------------------------------------------------------------------

const WHISPER_LANGUAGES = new Set([
  'af', 'am', 'ar', 'as', 'az', 'ba', 'be', 'bg', 'bn', 'bo', 'br', 'bs',
  'ca', 'cs', 'cy', 'da', 'de', 'el', 'en', 'es', 'et', 'eu', 'fa', 'fi',
  'fo', 'fr', 'gl', 'gu', 'ha', 'haw', 'he', 'hi', 'hr', 'ht', 'hu', 'hy',
  'id', 'is', 'it', 'ja', 'jw', 'ka', 'kk', 'km', 'kn', 'ko', 'la', 'lb',
  'ln', 'lo', 'lt', 'lv', 'mg', 'mi', 'mk', 'ml', 'mn', 'mr', 'ms', 'mt',
  'my', 'ne', 'nl', 'nn', 'no', 'oc', 'pa', 'pl', 'ps', 'pt', 'ro', 'ru',
  'sa', 'sd', 'si', 'sk', 'sl', 'sn', 'so', 'sq', 'sr', 'su', 'sv', 'sw',
  'ta', 'te', 'tg', 'th', 'tk', 'tl', 'tr', 'tt', 'uk', 'ur', 'uz', 'vi',
  'yi', 'yo', 'yue', 'zh'
])

/**
 * Validate a `language` argument the way `ToolExecutor.parseLocale` did
 * against `Transcription.supportedLocales()` — accepts ISO 639-1 codes and
 * region-tagged identifiers (`en-US` → `en`).
 */
export function validateLanguage(lang: string, pathLabel: string): string {
  const code = lang.trim().toLowerCase().split(/[-_]/)[0]
  if (!WHISPER_LANGUAGES.has(code)) {
    throw new Error(`${pathLabel}: on-device transcription does not support language '${lang}'.`)
  }
  return code
}

const MODEL_EN = 'Xenova/whisper-tiny.en'
const MODEL_MULTI = 'Xenova/whisper-tiny'

/** Which ONNX model a given (validated) language code runs on. */
export function modelIdForLanguage(language?: string | null): string {
  return !language || language === 'en' ? MODEL_EN : MODEL_MULTI
}

/** Payload-friendly model label for `get_transcript` / `inspect_media`. */
export function modelLabel(language?: string | null): string {
  return modelIdForLanguage(language)
}

// ---------------------------------------------------------------------------
// model loading
// ---------------------------------------------------------------------------

const modelCacheDir = (): string => path.join(storageDir(), 'models')
let cacheDirConfigured = false

/** Configure the HF cache lazily — module import must stay side-effect free. */
function ensureCacheDir(): void {
  if (!cacheDirConfigured) {
    env.cacheDir = modelCacheDir()
    cacheDirConfigured = true
  }
}

const asrLoads = new Map<string, Promise<any>>()

function friendlyLoadError(modelId: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Error(
    `Whisper model '${modelId}' could not be loaded: ${detail}. ` +
    `The first transcription downloads the model (~40 MB) from huggingface.co; ` +
    `once cached in ${modelCacheDir()} transcription works offline.`
  )
}

async function getAsr(modelId: string): Promise<any> {
  const pending = asrLoads.get(modelId)
  if (pending) return pending
  ensureCacheDir()
  const load = pipeline('automatic-speech-recognition', modelId, {
    dtype: 'q8',
    device: 'cpu'
  }).catch((e: unknown) => {
    asrLoads.delete(modelId)
    throw friendlyLoadError(modelId, e)
  })
  asrLoads.set(modelId, load)
  return load
}

// ---------------------------------------------------------------------------
// decode
// ---------------------------------------------------------------------------

/** FFmpeg → 16 kHz mono Float32 PCM (whisper's expected input format). */
async function decode16kMonoF32(file: string): Promise<Float32Array> {
  const tmp = path.join(os.tmpdir(), `palmier-stt-${createHash('sha1').update(file + Date.now()).digest('hex').slice(0, 12)}.f32`)
  try {
    const res = await runFfmpeg(
      ['-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', tmp],
      { timeoutMs: 600_000 }
    )
    if (res.code !== 0) {
      throw new Error(`audio decode failed: ${res.stderr.slice(-400)}`)
    }
    const buf = fs.readFileSync(tmp)
    const out = new Float32Array(Math.floor(buf.byteLength / 4))
    new Uint8Array(out.buffer).set(buf.subarray(0, out.byteLength))
    return out
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* already gone */ }
  }
}

// ---------------------------------------------------------------------------
// cache (memory + disk), mirroring TranscriptCache
// ---------------------------------------------------------------------------

const memCache = new Map<string, FileTranscript>()
const inflight = new Map<string, Promise<FileTranscript>>()
const MAX_MEM = 64

function cacheKey(file: string, language?: string): string {
  let stamp = 'missing'
  try {
    const st = fs.statSync(file)
    stamp = `${st.size}|${st.mtimeMs}`
  } catch { /* keep 'missing' — decode will fail with the real reason */ }
  return `${file}|${stamp}|${language ?? ''}`
}

function diskPath(key: string): string {
  return path.join(storageDir(), 'transcripts', `${createHash('sha1').update(key).digest('hex')}.json`)
}

function readDisk(key: string): FileTranscript | null {
  try {
    const raw = JSON.parse(fs.readFileSync(diskPath(key), 'utf8'))
    if (raw && Array.isArray(raw.words)) {
      const words: SourceWord[] = []
      for (const w of raw.words) {
        if (typeof w?.text === 'string' && Number.isFinite(w?.start) && Number.isFinite(w?.end)) {
          words.push({ text: String(w.text), start: Number(w.start), end: Number(w.end) })
        }
      }
      return { text: typeof raw.text === 'string' ? raw.text : '', words, language: typeof raw.language === 'string' ? raw.language : null }
    }
  } catch { /* corrupt or absent — re-transcribe */ }
  return null
}

function writeDisk(key: string, transcript: FileTranscript): void {
  try {
    const dir = path.join(storageDir(), 'transcripts')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(diskPath(key), JSON.stringify(transcript))
  } catch { /* cache is best-effort */ }
}

function putMem(key: string, transcript: FileTranscript): void {
  if (memCache.size >= MAX_MEM) {
    const oldest = memCache.keys().next().value
    if (oldest !== undefined) memCache.delete(oldest)
  }
  memCache.set(key, transcript)
}

// ---------------------------------------------------------------------------
// transcription
// ---------------------------------------------------------------------------

/** Whisper emits no time when a chunk timestamp pair collapses; give such words a
 *  minimal duration so cut planning and mapping treat them like any other word. */
const MIN_WORD_SECONDS = 0.04

async function transcribeUncached(file: string, language?: string): Promise<FileTranscript> {
  const audio = await decode16kMonoF32(file)
  if (!audio.length) throw new Error('audio decode produced no samples')

  const modelId = modelIdForLanguage(language)
  const asr = await getAsr(modelId)
  const opts: Record<string, unknown> = {
    return_timestamps: 'word',
    chunk_length_s: 30,
    stride_length_s: 5
  }
  if (language && modelId === MODEL_MULTI) opts.language = language

  const out = (await asr(audio, opts)) as {
    text?: string
    language?: string
    chunks?: Array<{ text?: string; timestamp?: [number, number] }>
  }

  const seconds = audio.length / 16000
  const words: SourceWord[] = []
  for (const c of Array.isArray(out?.chunks) ? out.chunks : []) {
    const text = typeof c?.text === 'string' ? c.text.trim() : ''
    if (!text || !Array.isArray(c?.timestamp)) continue
    let start = Number(c.timestamp[0])
    let end = Number(c.timestamp[1])
    if (!Number.isFinite(start)) continue
    start = Math.min(Math.max(start, 0), Math.max(0, seconds - 0.01))
    if (!Number.isFinite(end) || end <= start) end = start + MIN_WORD_SECONDS
    if (end > seconds) end = seconds
    if (end <= start) continue
    words.push({ text, start, end })
  }

  const reported = typeof out?.language === 'string' ? out.language : null
  const resolvedLanguage =
    modelId === MODEL_EN ? 'en' : (language ?? reported ?? null)
  const text = typeof out?.text === 'string' && out.text.trim()
    ? out.text.trim()
    : words.map((w) => w.text).join(' ')
  return { text, words, language: resolvedLanguage }
}

/**
 * Transcribe a media file to word-level timestamps (source seconds).
 * Concurrent calls for the same file share one run; results persist across
 * restarts under `storageDir()/transcripts`.
 */
export async function transcribeFile(file: string, language?: string): Promise<FileTranscript> {
  const key = cacheKey(file, language)
  const hit = memCache.get(key)
  if (hit) return hit
  const pending = inflight.get(key)
  if (pending) return pending

  const run = (async () => {
    const disk = readDisk(key)
    if (disk) {
      putMem(key, disk)
      return disk
    }
    const transcript = await transcribeUncached(file, language)
    writeDisk(key, transcript)
    putMem(key, transcript)
    return transcript
  })()
  inflight.set(key, run)
  try {
    return await run
  } finally {
    inflight.delete(key)
  }
}
