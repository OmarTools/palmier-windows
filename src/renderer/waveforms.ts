/**
 * Renderer waveform cache — one `media:waveform` round-trip per media ref serves
 * both the timeline clip visuals (`ClipVisuals`) and the audio meter
 * (`AudioMeterView`), the renderer half of the original's `MediaVisualCache`.
 */
import type { WaveformData } from '@shared/api'

const waveCache = new Map<string, Promise<WaveformData | null>>()

export function ensureWaveform(mediaRef: string): Promise<WaveformData | null> {
  let pending = waveCache.get(mediaRef)
  if (!pending) {
    pending = window.palmier.waveformData(mediaRef).catch(() => null)
    waveCache.set(mediaRef, pending)
  }
  return pending
}
