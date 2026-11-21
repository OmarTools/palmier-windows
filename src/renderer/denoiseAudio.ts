/**
 * Voice denoise — the renderer's half of `AudioEnhancer.swift` +
 * `EditorViewModel+AudioEnhance.swift`.
 *
 * The original bakes a fully wet file per media (`AudioEnhancer.denoisedAudio`, a
 * DeepFilterNet3 MLX model) and memoizes per-media state on the view model:
 * `denoiseBaked` (path in hand), `denoiseInFlight`, `denoiseFailed`. Playback picks the
 * wet file up through `CompositionBuilder.insertDenoisedTwin` — the wet twin track is
 * mixed at `denoiseAmount`, the source track at `1 − amount` (see `Preview.syncAudio`),
 * and scrub grains read the same blend (see `scrubAudio.ts`).
 *
 * This build has no bundled speech-enhancement model, so the bake is ffmpeg's `afftdn`
 * gate in main (`analysis/denoiseBake.ts`, UI-only `media:denoiseBake` IPC); the blend
 * math around it is the original's. `denoiseFailed` retries exactly as the original
 * documents — "adjust Strength to retry": a failure sticks for the configuration that
 * produced it (`sig`), and the next Strength/enable change clears it, mirroring
 * `setDenoise(enabled: true)` wiping `denoiseFailed` for the clip's media.
 *
 * `attachDenoise()` (mounted by `Preview`) subscribes to the store and runs
 * `enhancePendingDenoises()` on every timeline change — the port of the same call the
 * original makes after project open (`VideoProject`), Settings cache clears
 * (`resetAnalysisSessionState`), and each `setDenoise`. `window.__palmierDenoise` is
 * the probe hook (bakes are minutes-fast but not synchronous; e2e needs to await them).
 */
import type { Clip, Timeline } from '@shared/model'
import { useStore } from './store'
import { media, type MediaSources } from './media'

/** `Clip.denoiseEffectType`. */
export const DENOISE_EFFECT = 'audio.denoise'
/** `Clip.defaultDenoiseAmount` (= the effect registry's `amount` default). */
export const DEFAULT_DENOISE_AMOUNT = 0.6

/** `Clip.hasDenoiseEnabled` + `clip.denoiseAmount` folded: 0 = not denoising. */
export function denoiseAmountOf(clip: Clip): number {
  const fx = (clip.effects ?? []).find((e) => e.type === DENOISE_EFFECT && e.enabled !== false)
  if (!fx) return 0
  const raw = fx.params?.amount?.value
  const amount = typeof raw === 'number' && Number.isFinite(raw) ? raw : DEFAULT_DENOISE_AMOUNT
  return Math.min(1, Math.max(0, amount))
}

/**
 * The failure memo's key: what `denoiseFailed` protects until the user acts. A disabled
 * clip signs `off`, so re-enabling (or any Strength change) re-attempts — the exact
 * contract of `setDenoise` clearing the memo on `enabled: true`.
 */
function signature(clip: Clip): string {
  const amount = denoiseAmountOf(clip)
  return amount > 0 ? `on:${amount.toFixed(3)}` : 'off'
}

/** The per-media bake memo — `EditorViewModel.denoiseBaked/InFlight/Failed`. */
class DenoiseState {
  private paths = new Map<string, string>()
  private inFlight = new Set<string>()
  private failed = new Map<string, string>()
  private listeners = new Set<() => void>()
  /** Bumped on every memo change — `useSyncExternalStore`'s version token. */
  version = 0

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private notify(): void {
    this.version++
    for (const fn of this.listeners) fn()
  }

  /** `AudioEnhancer.cachedDenoisedURL(for:mediaRef:)` — the wet file, once baked. */
  pathFor(mediaRef: string): string | null {
    return this.paths.get(mediaRef) ?? null
  }

  /** `denoiseInFlight.contains(mediaRef)`. */
  isBaking(mediaRef: string): boolean {
    return this.inFlight.has(mediaRef)
  }

  /** `denoiseFailed.contains(mediaRef)`. */
  didFail(mediaRef: string): boolean {
    return this.failed.has(mediaRef)
  }

  /** `setDenoise(enabled: true)` — dropping the memo re-arms the bake. */
  clearFailure(mediaRef: string): void {
    if (this.failed.delete(mediaRef)) this.notify()
  }

  /** One bake begins — `false` while in flight, already baked, or failed at `sig`. */
  begin(mediaRef: string, sig: string): boolean {
    if (this.inFlight.has(mediaRef)) return false
    if (this.paths.has(mediaRef)) return false
    if (this.failed.get(mediaRef) === sig) return false
    this.inFlight.add(mediaRef)
    this.notify()
    return true
  }

  /** Land the bake: a path memoizes, `null` sticks for `sig` until the next change. */
  settle(mediaRef: string, sig: string, path: string | null): void {
    this.inFlight.delete(mediaRef)
    if (path) {
      this.paths.set(mediaRef, path)
      this.failed.delete(mediaRef)
    } else {
      this.failed.set(mediaRef, sig)
    }
    this.notify()
  }

  /** Probe hook — what the e2e awaits instead of guessing at bake timing. */
  snapshotState(): {
    baked: string[]
    baking: string[]
    failed: string[]
    version: number
  } {
    return {
      baked: [...this.paths.keys()],
      baking: [...this.inFlight],
      failed: [...this.failed.keys()],
      version: this.version
    }
  }
}

export const denoise = new DenoiseState()

/**
 * `EditorViewModel.enhanceAudioIfNeeded(for:)` — guards, then one background bake.
 * `null` from the IPC is `EnhanceError.noAudioTrack`/`writeFailed` → `denoiseFailed`.
 */
export function enhanceAudioIfNeeded(clip: Clip): void {
  const ref = clip.mediaRef
  const sig = signature(clip)
  if (sig === 'off') {
    // Disabling (or a Strength change landing as a new signature) must re-arm the
    // bake — the original clears `denoiseFailed` inside `setDenoise(enabled: true)`.
    denoise.clearFailure(ref)
    return
  }
  if (!denoise.begin(ref, sig)) return
  void (async () => {
    let path: string | null = null
    try {
      const res = await window.palmier.denoiseBake(ref)
      path = res && typeof res.path === 'string' && res.path ? res.path : null
    } catch {
      path = null
    }
    denoise.settle(ref, sig, path)
  })()
}

/** `EditorViewModel.enhancePendingDenoises()` — every denoising clip on the timeline. */
export function enhancePendingDenoises(timeline: Timeline | null | undefined): void {
  if (!timeline) return
  for (const track of timeline.tracks) {
    for (const clip of track.clips) enhanceAudioIfNeeded(clip)
  }
}

/** The active editor timeline, read without a hook (the subscription's payload). */
function timelineOf(state: ReturnType<typeof useStore.getState>): Timeline | null {
  const doc = state.snapshot?.doc
  if (!doc) return null
  return doc.timelines.find((t) => t.id === state.activeTimelineId) ?? doc.timelines[0] ?? null
}

/**
 * Mount the denoise listener (called once by `Preview`) — `enhancePendingDenoises`
 * after every timeline change, so a fresh project open or an agent's `denoise_audio`
 * call starts its bake without further prompting, exactly like the original's
 * `VideoProject` / `ToolExecutor+Denoise` paths funneling into `setDenoise`.
 * Also exposes `window.__palmierDenoise` for e2e probes.
 */
export function attachDenoise(): () => void {
  if (typeof window === 'undefined') return () => undefined
  const unsub = useStore.subscribe((state, prev) => {
    if (state.snapshot !== prev.snapshot || state.activeTimelineId !== prev.activeTimelineId) {
      enhancePendingDenoises(timelineOf(state))
    }
  })
  enhancePendingDenoises(timelineOf(useStore.getState()))
  ;(window as Window & { __palmierDenoise?: { state: () => ReturnType<DenoiseState['snapshotState']>; wets: () => ReturnType<MediaSources['wetStates']> } }).__palmierDenoise = {
    state: () => denoise.snapshotState(),
    wets: () => media.wetStates()
  }
  return unsub
}
