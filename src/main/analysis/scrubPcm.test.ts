import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterAll, describe, expect, it } from 'vitest'
import { SCRUB_SAMPLE_RATE, decodeAudioWindow, isNoAudioError } from './scrubPcm'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palmier-scrub-test-'))
const made: string[] = []

/** A 0.4 s stereo 48 kHz sine — pure Node, no fixture files to keep in sync. */
function sineWav(seconds: number, hz = SCRUB_SAMPLE_RATE): string {
  const file = path.join(dir, `sine-${made.length}.wav`)
  made.push(file)
  const n = Math.round(seconds * hz)
  const data = Buffer.alloc(n * 4)
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / hz) * 20000)
    data.writeInt16LE(v, i * 4)
    data.writeInt16LE(-v, i * 4 + 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(2, 22) // stereo
  header.writeUInt32LE(hz, 24)
  header.writeUInt32LE(hz * 4, 28) // byte rate
  header.writeUInt16LE(4, 32) // block align
  header.writeUInt16LE(16, 34) // bits per sample
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  fs.writeFileSync(file, Buffer.concat([header, data]))
  return file
}

/** A 1×1 PNG — no audio stream at all. */
function tinyPng(): string {
  const file = path.join(dir, 'tile.png')
  made.push(file)
  fs.writeFileSync(
    file,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    )
  )
  return file
}

afterAll(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

describe('decodeAudioWindow (ScrubAudioEngine.decodeWindow via ffmpeg)', () => {
  it('decodes a window as 48 kHz stereo s16 with the sine audible', async () => {
    const wav = sineWav(0.4)
    const res = await decodeAudioWindow(wav, 0, 2)
    expect(res).not.toBeNull()
    expect(res && 'samples' in res).toBe(true)
    const samples = (res as { samples: Int16Array }).samples
    // ~0.4 s × 48 000 × 2 channels; ffmpeg may pad the tail slightly.
    expect(samples.length).toBeGreaterThan(30_000)
    expect(samples.length).toBeLessThan(45_000)
    let peak = 0
    for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
    expect(peak).toBeGreaterThan(15_000) // the 20 000-amplitude sine survives
  })

  it('seeks inside the file (a later window starts later and runs shorter)', async () => {
    const wav = sineWav(0.4)
    const head = await decodeAudioWindow(wav, 0, 2)
    const tail = await decodeAudioWindow(wav, 0.2, 2)
    const a = (head as { samples: Int16Array }).samples.length
    const b = (tail as { samples: Int16Array }).samples.length
    expect(b).toBeGreaterThan(0)
    expect(b).toBeLessThan(a)
  })

  it('returns an empty window past the end of the file (the renderer derives EOF)', async () => {
    const wav = sineWav(0.4)
    const res = await decodeAudioWindow(wav, 5, 2)
    expect(res && 'samples' in res).toBe(true)
    expect((res as { samples: Int16Array }).samples.length).toBe(0)
  })

  it('answers { noAudio: true } for media without an audio stream', async () => {
    const png = tinyPng()
    const res = await decodeAudioWindow(png, 0, 1)
    expect(res).toEqual({ noAudio: true })
  })

  it('answers null for a transient failure (missing file)', async () => {
    const res = await decodeAudioWindow(path.join(dir, 'nope-12345.mp4'), 0, 1)
    expect(res).toBeNull()
  })
})

describe('isNoAudioError', () => {
  it("matches ffmpeg's no-stream wording", () => {
    expect(isNoAudioError('Output file does not contain any stream')).toBe(true)
    expect(isNoAudioError("Stream map '0:a' matches no streams")).toBe(true)
  })

  it('leaves other failures to the retry backoff', () => {
    expect(isNoAudioError('Error opening input files: No such file or directory')).toBe(false)
    expect(isNoAudioError('Invalid data found when processing input')).toBe(false)
    expect(isNoAudioError('ffmpeg failed (exit -22)')).toBe(false)
  })
})
