/**
 * Exact text layers for the FFmpeg exporter.
 *
 * `drawtext` can never match the editor: it has no per-glyph fallback, no tracking,
 * no rounded background, no blur, and its font metrics differ from Chromium's. The
 * preview already owns the one correct renderer — `rasterizeText` in the renderer
 * process — so the exporter asks that renderer for a transparent PNG of each static
 * text clip and overlays it as a normal layer. Fonts, wrapping, case, underline,
 * shadows, backgrounds and non-Latin scripts therefore land in the file exactly as
 * they appear on screen.
 *
 * Animated text (animation presets) still travels through the drawtext fallback and
 * keeps its aggregated warning; keyframed text is rasterized at its clip-start pose
 * and warned about, just like keyframed video.
 */
import crypto from 'node:crypto'
import path from 'node:path'
import type { Clip, Timeline } from '@shared/model'
import { storageDir } from '../store'
import { hasRenderer, renderTextLayer } from '../framebridge'

export interface TextLayerAsset {
  /** PNG path in `export-tmp`, also pushed into the graph's temp-file list. */
  path: string
  width: number
  height: number
  /** PNG bytes, written by the export job (a dry run never writes them). */
  buffer: Buffer
  /**
   * Tilted clips arrive pre-warped: the PNG already carries X/Y perspective, Z
   * rotation and flips, and this normalized box replaces the natural-box geometry.
   */
  warped?: { x: number; y: number; w: number; h: number }
}

export interface TextLayerPreparation {
  layers: Map<string, TextLayerAsset>
  warnings: string[]
}

/** One cached raster keyed by everything `rasterizeText` actually reads. */
interface CacheEntry {
  dataUrl: string
  width: number
  height: number
  warped?: { x: number; y: number; w: number; h: number }
  at: number
}

const CACHE_TTL_MS = 5 * 60_000
const CACHE_LIMIT = 128
const rasterCache = new Map<string, CacheEntry>()

const isTextClip = (clip: Clip): boolean =>
  clip.mediaType === 'text' || clip.mediaType === 'caption'

const animatedText = (clip: Clip): boolean =>
  !!clip.textAnimation && clip.textAnimation.preset !== 'none'

const keyframedText = (clip: Clip): boolean =>
  !!(
    clip.scaleTrack?.keyframes?.length ||
    clip.positionTrack?.keyframes?.length ||
    clip.rotationTrack?.keyframes?.length ||
    clip.opacityTrack?.keyframes?.length
  )

/**
 * Everything `rasterizeText` reads for a static clip. `textContent`, the style and
 * the scale keyframes (folded into `fontScale` by `textStyleAt`) are the only inputs;
 * the transform is applied later by the graph, and fades/opacity are layer filters.
 */
function rasterKey(clip: Clip, width: number, height: number): string {
  const payload = JSON.stringify({
    w: Math.round(width),
    h: Math.round(height),
    content: clip.textContent ?? '',
    style: clip.textStyle ?? null,
    // Tilted clips are warped by the renderer, so the transform inputs belong in the
    // key; otherwise an edit to position/size/tilt would reuse the old warp.
    transform: clip.transform ?? null,
    scale: clip.scaleTrack?.keyframes ?? null,
    position: clip.positionTrack?.keyframes ?? null,
    rotation: clip.rotationTrack?.keyframes ?? null,
  })
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16)
}

function decodePng(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) throw new Error('malformed image data URL')
  return Buffer.from(dataUrl.slice(comma + 1), 'base64')
}

function cacheGet(key: string): CacheEntry | null {
  const hit = rasterCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    rasterCache.delete(key)
    return null
  }
  return hit
}

function cacheSet(key: string, entry: CacheEntry): void {
  rasterCache.set(key, entry)
  while (rasterCache.size > CACHE_LIMIT) {
    const oldest = rasterCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    rasterCache.delete(oldest)
  }
}

/**
 * Prepare one transparent PNG per static text clip. Returns the layers keyed by clip
 * id plus warnings for cases where the graph will fall back to drawtext or freeze a
 * keyframed pose. When no editor window is open nothing is attempted: the graph's
 * existing drawtext path still produces a file, with a loud warning.
 */
export async function prepareTextLayers(
  timeline: Timeline,
): Promise<TextLayerPreparation> {
  const layers = new Map<string, TextLayerAsset>()
  const warnings: string[] = []

  const clips: Clip[] = []
  for (const track of timeline.tracks) {
    if (track.type === 'audio' || track.hidden) continue
    for (const clip of track.clips) {
      if (!isTextClip(clip)) continue
      if (Math.max(0, Math.round(clip.durationFrames)) <= 0) continue
      if (!clip.textStyle) continue
      if (!(clip.textContent ?? '').trim()) continue
      clips.push(clip)
    }
  }
  if (!clips.length) return { layers, warnings }

  // Animated presets are the one family the static raster cannot represent; the
  // drawtext fallback is still honest (text content, correct z-order, fades) and the
  // graph emits the existing aggregated TEXT ANIMATION warning.
  const staticClips = clips.filter(
    (clip) => !animatedText(clip) && (!clip.textFillMode || clip.textFillMode === 'color')
  )

  if (!staticClips.length) return { layers, warnings }
  if (!hasRenderer()) {
    warnings.push(
      `text layers need the editor window: ${staticClips.length} static text ` +
        `${staticClips.length === 1 ? 'clip exports' : 'clips export'} with FFmpeg drawtext ` +
        '(approximate fonts/spacing/background).',
    )
    return { layers, warnings }
  }

  const requestFrame = (clip: Clip): number => Math.max(0, Math.round(clip.startFrame))

  for (const clip of staticClips) {
    const key = rasterKey(clip, timeline.width, timeline.height)
    const file = `text-layer-${key}.png`
    let entry = cacheGet(key)
    if (!entry) {
      try {
        const reply = await renderTextLayer({
          timelineId: timeline.id,
          clipId: clip.id,
          frame: requestFrame(clip),
        })
        entry = {
          dataUrl: reply.dataUrl,
          width: reply.width,
          height: reply.height,
          ...(reply.warped ? { warped: reply.warped } : {}),
          at: Date.now(),
        }
        cacheSet(key, entry)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        warnings.push(
          `text clip "${clip.id}": exact raster unavailable (${msg}); exported with FFmpeg ` +
            'drawtext (approximate).',
        )
        continue
      }
    }
    if (!(entry.width > 0) || !(entry.height > 0)) {
      warnings.push(
        `text clip "${clip.id}": raster has no size; exported with FFmpeg drawtext (approximate).`,
      )
      continue
    }
    const buffer = decodePng(entry.dataUrl)
    layers.set(clip.id, {
      path: path.join(storageDir(), 'export-tmp', file),
      width: entry.width,
      height: entry.height,
      buffer,
      ...(entry.warped ? { warped: entry.warped } : {}),
    })
    if (keyframedText(clip)) {
      warnings.push(
        `text clip "${clip.id}" has keyframed animation; exported at its clip-start pose (approx).`,
      )
    }
  }

  return { layers, warnings }
}

/** Test/debug helper: drop cached rasters so a changed renderer is observed. */
export function clearTextLayerCache(): void {
  rasterCache.clear()
}
