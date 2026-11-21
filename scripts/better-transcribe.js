/**
 * Transcribes the source video with a MUCH better Whisper model than the app's
 * hardcoded whisper-tiny, reusing the app's own @huggingface/transformers install.
 * Emits word-level timestamps as clean UTF-8 JSON.
 *
 *   node better-transcribe.js [Xenova/whisper-small]
 */
const { pipeline, env } = require('C:/Users/aottw/Documents/Default Project/palmier-windows/node_modules/@huggingface/transformers')
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const FFMPEG = 'C:/Users/aottw/Documents/Default Project/palmier-windows/node_modules/ffmpeg-static/ffmpeg.exe'
const SRC = 'C:/Users/aottw/Downloads/WhatsApp Video 2026-10-11 at 10.02.49 PM.mp4'
const MODEL = process.argv[2] || 'Xenova/whisper-small'
const OUT = 'C:/Users/aottw/AppData/Local/Temp/opencode/words.json'

env.cacheDir = 'C:/Users/aottw/AppData/Local/Temp/opencode/hf-cache'
env.allowLocalModels = false

function decode() {
  const tmp = path.join(os.tmpdir(), `ar16k-${Date.now()}.f32`)
  execFileSync(FFMPEG, ['-y', '-i', SRC, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', tmp], { stdio: 'pipe' })
  const buf = fs.readFileSync(tmp)
  const out = new Float32Array(Math.floor(buf.byteLength / 4))
  new Uint8Array(out.buffer).set(buf.subarray(0, out.byteLength))
  try { fs.unlinkSync(tmp) } catch {}
  return out
}

;(async () => {
  const t0 = Date.now()
  console.log('decoding audio...')
  const audio = decode()
  console.log(`decoded ${(audio.length / 16000).toFixed(1)}s of audio`)

  console.log(`loading ${MODEL} (first run downloads it)...`)
  const asr = await pipeline('automatic-speech-recognition', MODEL, { dtype: 'q8', device: 'cpu' })
  console.log(`model loaded in ${((Date.now() - t0) / 1000).toFixed(0)}s, transcribing...`)

  const out = await asr(audio, {
    return_timestamps: 'word',
    chunk_length_s: 30,
    stride_length_s: 5,
    language: 'ar',
    task: 'transcribe'
  })

  const words = (out.chunks || [])
    .filter(c => c.timestamp && typeof c.timestamp[0] === 'number')
    .map(c => ({ text: String(c.text || '').trim(), start: c.timestamp[0], end: c.timestamp[1] == null ? c.timestamp[0] + 0.25 : c.timestamp[1] }))
    .filter(w => w.text.length)

  fs.writeFileSync(OUT, JSON.stringify({ model: MODEL, text: out.text, words }, null, 2), 'utf8')
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s — ${words.length} words -> ${OUT}`)
  console.log('----')
  console.log(out.text)
})().catch(e => { console.error('ERR:', e && e.message ? e.message : e); process.exit(1) })
