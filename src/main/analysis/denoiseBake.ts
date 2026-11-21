/**
 * Voice-denoise bakes — main's half of the original's `AudioEnhancer.swift`.
 *
 * The original decodes each source's audio, runs DeepFilterNet3 (a bundled MLX speech
 * enhancer) per channel, and caches the FULLY WET result as
 * `<storage>/EnhancedAudio/<mediaRef>_<sizeMtimeTag>_wet.caf`; playback then blends it
 * dry/wet by `denoiseAmount` (the wet twin track at gain `amount`, the original at
 * `1 − amount` — `CompositionBuilder.insertDenoisedTwin` + the audio-mix gains).
 *
 * This build has no bundled speech-enhancement model (honest approximation, same as
 * before but deeper): the bake is ffmpeg's `afftdn` spectral gate at a FIXED depth —
 * `DENOISE_NR` — because in the original the bake is strength-independent too; the
 * Strength slider only sets the dry/wet MIX. Cache keying mirrors
 * `DiskCache.sizeMtimeTag` (source size + mtime, so a re-import re-bakes) and a
 * successful bake drops the media's stale siblings (`removeStaleCaches`). The cache
 * file is m4a/AAC rather than CAF/PCM — playable by `<audio>` elements and the ffmpeg
 * exporter alike, a tenth the disk.
 *
 * The renderer drives all of this through the UI-only `media:denoiseBake` IPC (the MCP
 * surface stays at 50) and memoizes per mediaRef exactly like
 * `EditorViewModel.denoiseBaked/denoiseInFlight/denoiseFailed`.
 */
import fs from 'fs'
import path from 'path'
import { runFfmpeg } from '../ffmpeg'
import { storageDir } from '../store'

/** The gate depth every bake uses — strength is the playback mix, not the bake. */
export const DENOISE_NR = 12

/** `<storage>/EnhancedAudio` — the original's `DiskCache(named: "EnhancedAudio")`. */
export function denoiseCacheRoot(): string {
  return path.join(storageDir(), 'EnhancedAudio')
}

/** `DiskCache.sizeMtimeTag(for:)` — a source edit (size or mtime) re-bakes. */
export function sizeMtimeTag(file: string): string {
  const st = fs.statSync(file)
  return `${st.size}-${Math.floor(st.mtimeMs / 1000)}`
}

/** `AudioEnhancer.denoisedURL(for:mediaRef:)` — the wet file this source bakes to. */
export function denoisedCachePath(file: string, mediaRef: string, root = denoiseCacheRoot()): string {
  return path.join(root, `${mediaRef}_${sizeMtimeTag(file)}_wet.m4a`)
}

/** `AudioEnhancer.cachedDenoisedURL(for:mediaRef:)` — the cache hit, or null. */
export function cachedDenoisedPath(file: string, mediaRef: string, root = denoiseCacheRoot()): string | null {
  try {
    const p = denoisedCachePath(file, mediaRef, root)
    return fs.existsSync(p) ? p : null
  } catch {
    return null
  }
}

/** `AudioEnhancer.removeStaleCaches(for:keeping:)` — one wet file per mediaRef. */
export function removeStaleCaches(mediaRef: string, keep: string, root = denoiseCacheRoot()): void {
  let entries: string[]
  try {
    entries = fs.readdirSync(root)
  } catch {
    return
  }
  const keepName = path.basename(keep)
  for (const name of entries) {
    if (!name.startsWith(`${mediaRef}_`) || name === keepName) continue
    try {
      fs.unlinkSync(path.join(root, name))
    } catch {
      /* another bake racing is fine */
    }
  }
}

/**
 * `AudioEnhancer.denoisedAudio(for:mediaRef:)` — bake the wet file and hand back its
 * path. The output is written to a `.writing` temp and moved over the destination
 * (`FileIO.moveReplacingDestination`), so a concurrent reader never sees a partial
 * file. Throws on failure (no audio track, ffmpeg error) — the IPC turns that into the
 * renderer's `denoiseFailed` memo, which the Inspector surfaces.
 */
export async function bakeDenoised(
  file: string,
  mediaRef: string,
  root = denoiseCacheRoot()
): Promise<string> {
  const out = denoisedCachePath(file, mediaRef, root)
  if (fs.existsSync(out)) return out
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const tmp = path.join(path.dirname(out), `.writing-${process.pid}-${Date.now()}-${path.basename(out)}`)
  try {
    await runFfmpeg(
      [
        '-i', file,
        '-vn',
        '-af', `afftdn=nr=${DENOISE_NR}`,
        '-c:a', 'aac',
        '-b:a', '192k',
        tmp,
      ],
      // Full-source bakes: generous ceiling (the original runs unbounded in a
      // background task), still bounded so a wedged decoder can't pin the process.
      { timeoutMs: 600_000 }
    )
    if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
      throw new Error(`denoise bake produced no audio for ${mediaRef}`)
    }
    try {
      fs.unlinkSync(out)
    } catch {
      /* first bake */
    }
    fs.renameSync(tmp, out)
    removeStaleCaches(mediaRef, out, root)
    return out
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* already gone */
    }
    throw err
  }
}
