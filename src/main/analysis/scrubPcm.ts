/**
 * Scrub-audio PCM windows — main's half of `ScrubAudioEngine`.
 *
 * The original random-access reads the preview asset through `AVAssetReader`
 * (`decodeWindow`) into 2-second `PCMWindow`s at 48 kHz stereo. ffmpeg's accurate
 * input seek (`-ss` before `-i`, `accurate_seek` on by default) is this platform's
 * equivalent: one decode of `[start, start + seconds)` to interleaved s16le, handed
 * to the renderer over IPC (UI-only `media:audioWindow`, the MCP surface unchanged).
 *
 * Answers distinguish the original's three cases:
 *  - `{ samples }` — decoded PCM, possibly short/empty at the file's end (the
 *    renderer treats a short window as "the file ends here", like `canServe`
 *    refusing a grain past the asset's last sample);
 *  - `{ noAudio: true }` — no audio stream to decode (`hasAudioTracks == false`:
 *    the renderer caches this per media and feeds silence without respawning);
 *  - `null` — transient failure (offline volume, locked file): the renderer's
 *    one-second retry backoff (`failedDecodeRetryDelay`) applies.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash } from 'crypto'
import { runFfmpeg } from '../ffmpeg'
import type { AudioWindowResult } from '@shared/api'

/** `ScrubAudioEngine.sampleRate` / `channelCount`. */
export const SCRUB_SAMPLE_RATE = 48_000
export const SCRUB_CHANNELS = 2

/** `ScrubAudioEngine.cacheFrameCount / sampleRate` — one window spans two seconds. */
export const SCRUB_WINDOW_SECONDS = 2

/** ffmpeg's wording when the input has no audio stream left for the output. */
export function isNoAudioError(stderr: string): boolean {
  return /does not contain any stream|matches no streams/i.test(stderr)
}

/**
 * Decode `[startSec, startSec + seconds)` of `file` as 48 kHz stereo s16 PCM.
 * `startSec <= 0` omits `-ss` entirely (a zero seek is a no-op, and some demuxers
 * mishandle it).
 */
export async function decodeAudioWindow(
  file: string,
  startSec: number,
  seconds: number
): Promise<AudioWindowResult | null> {
  const tmp = path.join(
    os.tmpdir(),
    `palmier-scrub-${createHash('sha1').update(`${file}|${startSec}|${Date.now()}`).digest('hex').slice(0, 12)}.pcm`
  )
  try {
    const args: string[] = []
    const start = Math.max(0, startSec)
    if (start > 0) args.push('-ss', String(start))
    args.push(
      '-i', file,
      '-t', String(Math.max(0.01, seconds)),
      '-vn',
      '-ac', String(SCRUB_CHANNELS),
      '-ar', String(SCRUB_SAMPLE_RATE),
      '-f', 's16le',
      tmp
    )
    // `runFfmpeg` prepends `-hide_banner -y` and throws on a non-zero exit.
    await runFfmpeg(args, { timeoutMs: 30_000 })
    const buf = fs.readFileSync(tmp)
    const even = buf.byteLength - (buf.byteLength % 2)
    const ab = buf.byteOffset % 2 === 0
      ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + even)
      : Uint8Array.from(buf.subarray(0, even)).buffer
    return { samples: new Int16Array(ab, 0, even / 2) }
  } catch (err) {
    // `runFfmpeg` reports a failed decode by throwing, with the stderr tail in the
    // message — classify that the same way the original separates "no audio track"
    // (silence forever) from a transient failure (one-second backoff upstream).
    const message = err instanceof Error ? err.message : String(err)
    if (isNoAudioError(message)) return { noAudio: true }
    return null
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* already gone */ }
  }
}
