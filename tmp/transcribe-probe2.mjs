// Probe B: find a whisper ONNX export that supports return_timestamps:'word'
// (requires cross-attention outputs) and print word chunks for the TTS fixture.
import { pipeline } from '@huggingface/transformers'
import { execFileSync } from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const raw = path.join(root, 'tmp', 'speech-f32.raw')
if (!fs.existsSync(raw)) {
  execFileSync(ffmpegPath, ['-y', '-i', path.join(root, 'tmp', 'speech-fixture.wav'),
    '-ac', '1', '-ar', '16000', '-f', 'f32le', raw])
}
const buf = fs.readFileSync(raw)
const audio = new Float32Array(Uint8Array.from(buf).buffer)

const candidates = [
  ['Xenova/whisper-tiny.en', 'q8'],
  ['onnx-community/whisper-tiny.en', 'fp32'],
  ['Xenova/whisper-tiny.en', undefined],
  ['onnx-community/whisper-tiny.en', undefined]
]

for (const [model, dtype] of candidates) {
  try {
    const opts = { device: 'cpu' }
    if (dtype) opts.dtype = dtype
    const t0 = Date.now()
    const asr = await pipeline('automatic-speech-recognition', model, opts)
    const out = await asr(audio, { return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5 })
    console.log(`SUCCESS ${model} dtype=${dtype ?? 'default'} in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    console.log(JSON.stringify(out, null, 2).slice(0, 3500))
    break
  } catch (e) {
    console.log(`FAIL ${model} dtype=${dtype ?? 'default'} -> ${String(e.message).slice(0, 180)}`)
  }
}
