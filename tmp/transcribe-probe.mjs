// Feasibility probe: can @huggingface/transformers transcribe the TTS fixture
// with WORD timestamps? Prints the raw pipeline output for inspection.
import { pipeline } from '@huggingface/transformers'
import { execFileSync } from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wav = path.join(root, 'tmp', 'speech-fixture.wav')
const raw = path.join(root, 'tmp', 'speech-f32.raw')

execFileSync(ffmpegPath, ['-y', '-i', wav, '-ac', '1', '-ar', '16000', '-f', 'f32le', raw])
const buf = fs.readFileSync(raw)
const audio = new Float32Array(Uint8Array.from(buf).buffer)
console.log('audio seconds:', (audio.length / 16000).toFixed(2))

const t0 = Date.now()
const transcriber = await pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny.en', {
  dtype: 'q8',
  device: 'cpu'
})
console.log('model loaded in', ((Date.now() - t0) / 1000).toFixed(1), 's')

const t1 = Date.now()
const out = await transcriber(audio, {
  return_timestamps: 'word',
  chunk_length_s: 30,
  stride_length_s: 5
})
console.log('transcribed in', ((Date.now() - t1) / 1000).toFixed(1), 's')
console.log(JSON.stringify(out, null, 2).slice(0, 4000))

