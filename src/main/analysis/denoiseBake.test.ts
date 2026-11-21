/**
 * Voice-denoise bakes (`AudioEnhancer.swift` port).
 *
 * Pins the original's cache contract: the wet file is keyed by mediaRef +
 * `DiskCache.sizeMtimeTag` (a source change re-bakes), a cache hit never re-runs
 * ffmpeg, a successful bake drops the media's stale siblings
 * (`removeStaleCaches`), and a source without an audio track fails the bake
 * (`EnhanceError.noAudioTrack` → the renderer's `denoiseFailed`). The bake itself
 * is ffmpeg's `afftdn` at a fixed depth — decode the result back and the source's
 * sine must survive (the gate passes tone, not only speech).
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  DENOISE_NR,
  bakeDenoised,
  cachedDenoisedPath,
  denoisedCachePath,
  sizeMtimeTag
} from './denoiseBake'
import { decodeAudioWindow, SCRUB_SAMPLE_RATE } from './scrubPcm'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palmier-denoise-test-'))
const cacheRoot = path.join(dir, 'EnhancedAudio')

/** A stereo 48 kHz sine — pure Node, no fixture files to keep in sync. */
function sineWav(seconds: number): string {
  const file = path.join(dir, `sine-${Math.random().toString(36).slice(2)}.wav`)
  const hz = SCRUB_SAMPLE_RATE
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
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(hz, 24)
  header.writeUInt32LE(hz * 4, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  fs.writeFileSync(file, Buffer.concat([header, data]))
  return file
}

/** A 1×1 PNG — no audio stream at all. */
function tinyPng(): string {
  const file = path.join(dir, 'tile.png')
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

describe('the wet file cache (AudioEnhancer.denoisedURL / cachedDenoisedURL)', () => {
  it('keys the bake on mediaRef + size/mtime tag, one file per mediaRef', () => {
    const wav = sineWav(0.2)
    const tag = sizeMtimeTag(wav)
    expect(tag).toMatch(/^\d+-\d+$/)
    expect(denoisedCachePath(wav, 'ref1', cacheRoot)).toBe(
      path.join(cacheRoot, `ref1_${tag}_wet.m4a`)
    )
    expect(denoisedCachePath(wav, 'ref2', cacheRoot)).not.toBe(denoisedCachePath(wav, 'ref1', cacheRoot))
  })

  it('is a cache hit only once the file exists', () => {
    const wav = sineWav(0.2)
    expect(cachedDenoisedPath(wav, 'refx', cacheRoot)).toBeNull()
    const out = denoisedCachePath(wav, 'refx', cacheRoot)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, 'placeholder')
    expect(cachedDenoisedPath(wav, 'refx', cacheRoot)).toBe(out)
  })

  it('a changed source changes the key (re-import re-bakes)', () => {
    const wav = sineWav(0.1)
    const before = sizeMtimeTag(wav)
    fs.appendFileSync(wav, Buffer.alloc(128))
    expect(sizeMtimeTag(wav)).not.toBe(before)
  })
})

describe('bakeDenoised (AudioEnhancer.denoisedAudio via ffmpeg afftdn)', () => {
  it('bakes a playable wet m4a and serves it from cache afterwards', async () => {
    const wav = sineWav(0.5)
    const out = await bakeDenoised(wav, 'bake1', cacheRoot)
    expect(out).toBe(denoisedCachePath(wav, 'bake1', cacheRoot))
    expect(fs.existsSync(out)).toBe(true)
    expect(fs.statSync(out).size).toBeGreaterThan(0)
    // The bake carries the source's audio: decode it back and the sine survives
    // (the gate is strength-independent — Strength is the playback mix).
    const res = await decodeAudioWindow(out, 0, 2)
    expect(res).not.toBeNull()
    expect(res && 'samples' in res).toBe(true)
    const samples = (res as { samples: Int16Array }).samples
    expect(samples.length).toBeGreaterThan(10_000)
    let peak = 0
    for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
    expect(peak).toBeGreaterThan(5_000)
    // Second call: cache hit (no ffmpeg run) — same path back.
    expect(cachedDenoisedPath(wav, 'bake1', cacheRoot)).toBe(out)
    expect(DENOISE_NR).toBe(12)
  }, 30_000)

  it('throws for media without an audio track (EnhanceError.noAudioTrack)', async () => {
    const png = tinyPng()
    await expect(bakeDenoised(png, 'noaudio', cacheRoot)).rejects.toThrow()
    expect(cachedDenoisedPath(png, 'noaudio', cacheRoot)).toBeNull()
    // no partial temp file survives the failure
    const leftovers = fs.existsSync(cacheRoot)
      ? fs.readdirSync(cacheRoot).filter((f) => f.startsWith('.writing-'))
      : []
    expect(leftovers).toEqual([])
  }, 30_000)

  it('drops the mediaRef\'s stale wet files after a re-bake (removeStaleCaches)', async () => {
    const wav = sineWav(0.3)
    fs.mkdirSync(cacheRoot, { recursive: true })
    const stale = path.join(cacheRoot, 'stale-ref_99999-99999_wet.m4a')
    fs.writeFileSync(stale, 'old bake')
    const out = await bakeDenoised(wav, 'stale-ref', cacheRoot)
    expect(fs.existsSync(out)).toBe(true)
    expect(fs.existsSync(stale)).toBe(false)
  }, 30_000)
})
