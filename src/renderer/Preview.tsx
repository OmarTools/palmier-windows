/**
 * Preview — canvas compositor host plus the playback clock, the scrub bar under it
 * (`PreviewScrubBar`), the transport row, and the slip two-up that covers the canvas
 * while a slip drag is out.
 *
 * One rAF-driven render path serves the on-screen canvas; the MCP frame bridge
 * (`render:frame`) composites through the very same `compositeInto` into an
 * off-screen canvas, so what `inspect_timeline` returns is what you see here.
 */
import { useEffect, useRef, useState } from 'react'
import { clipEnd, type Timeline } from '@shared/model'
import { useStore, useTimeline, timelineFrames } from './store'
import { compositeInto, sourceSeconds, volumeAt } from './compositor'
import { media } from './media'
import { runAction } from './actions'
import { formatTimecode } from './timecode'
import { t as tx } from './i18n'
import { PreviewScrubBar } from './PreviewScrubBar'
import { attachScrubAudio } from './scrubAudio'
import { attachDenoise, denoise, denoiseAmountOf } from './denoiseAudio'
import { PreviewOverlay, applyChromaArmPatch, applyOverlayOverride, type OverlayOverride } from './PreviewOverlay'
import { SlipTwoUp } from './SlipTwoUp'

const MAX_PREVIEW_WIDTH = 1280

/** One transport glyph — SF Symbol stand-in, `fill: currentColor` at 15 px in a 28 px hit box. */
function glyph(d: string): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

/** `transportButton` — plain button, `FontSize.sm` glyph, `Text.secondary`, hover radius 6. */
function Tr(props: { label: string; onClick: () => void; disabled?: boolean; children: JSX.Element }): JSX.Element {
  return (
    <button
      className="tr-btn"
      title={props.label}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  )
}

/**
 * Drives every audio-bearing element so scrubbing and playback stay in sync.
 *
 * Denoised media play their baked wet twin beside the source — the port of
 * `CompositionBuilder.insertDenoisedTwin`'s audio-mix gains: source at
 * `1 − denoiseAmount`, wet twin at `denoiseAmount`, both under the same clip gain,
 * track mute and preview mute. The twin mirrors the source element's transport
 * (same seek tolerance, same play/pause branches) so the blend never drifts.
 */
async function syncAudio(timeline: Timeline, frame: number, playing: boolean): Promise<void> {
  const active = new Set<string>()
  for (const track of timeline.tracks) {
    const trackMuted = track.muted
    for (const clip of track.clips) {
      if (clip.mediaType !== 'audio' && clip.mediaType !== 'video') continue
      if (frame < clip.startFrame || frame >= clipEnd(clip)) continue
      active.add(clip.mediaRef)
      const el = await media.video(clip.mediaRef)
      if (!el) continue
      const base = volumeAt(clip, frame)
      const amount = denoiseAmountOf(clip)
      const wetPath = amount > 0 ? denoise.pathFor(clip.mediaRef) : null
      const wetEl = wetPath ? media.wet(clip.mediaRef, await media.url(wetPath)) : null
      const dryGain = base * (wetEl ? 1 - amount : 1)
      const wetGain = wetEl ? base * amount : 0
      el.volume = Math.max(0, Math.min(1, dryGain))
      if (wetEl) wetEl.volume = Math.max(0, Math.min(1, wetGain))
      const audible = playing && !media.muted && !trackMuted && (dryGain > 0 || wetGain > 0)
      // +1ms: same reason as the draw path in compositor.ts — seeking to a frame's exact
      // start time can land on the previous frame (see rasterForClip).
      const t = sourceSeconds(clip, frame, timeline.fps) + 1 / 1000
      if (audible) {
        if (Math.abs(el.currentTime - t) > 0.15) el.currentTime = t
        if (el.paused) void el.play().catch(() => undefined)
        if (wetEl) {
          if (Math.abs(wetEl.currentTime - t) > 0.15) wetEl.currentTime = t
          if (wetEl.paused) void wetEl.play().catch(() => undefined)
        }
      } else if (playing && clip.mediaType === 'audio') {
        el.pause()
        if (wetEl) wetEl.pause()
      } else if (!playing) {
        if (Math.abs(el.currentTime - t) > 0.05) el.currentTime = t
        el.pause()
        if (wetEl) {
          if (Math.abs(wetEl.currentTime - t) > 0.05) wetEl.currentTime = t
          wetEl.pause()
        }
      }
    }
  }
  media.pauseExcept(active)
}

export function Preview(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sequence = useRef(0)
  const snapshot = useStore((s) => s.snapshot)
  const activeTimelineId = useStore((s) => s.activeTimelineId)
  const playhead = useStore((s) => s.playhead)
  const playing = useStore((s) => s.playing)
  const grid = useStore((s) => s.grid)
  const muted = useStore((s) => s.muted)
  const setPlayhead = useStore((s) => s.setPlayhead)
  const setPlaying = useStore((s) => s.setPlaying)
  const timeline = useTimeline()
  const [failed, setFailed] = useState(false)
  // In-flight overlay gesture: a preview-only clip patch the compositor folds in so
  // the frame follows the drag without a document write (the commit lands on release).
  const [overlay, setOverlay] = useState<OverlayOverride | null>(null)
  // The key-color sampler, armed: its clip's `key.chroma` renders disabled — the same
  // preview-only idea, so the tap reads the un-keyed frame (see `applyChromaArmPatch`).
  const chromaSampling = useStore((s) => s.chromaSampling)

  const totalFrames = timelineFrames(timeline)

  // Canvas backing resolution follows the timeline aspect.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !timeline) return
    const scale = Math.min(1, MAX_PREVIEW_WIDTH / Math.max(1, timeline.width))
    canvas.width = Math.max(1, Math.round(timeline.width * scale))
    canvas.height = Math.max(1, Math.round(timeline.height * scale))
  }, [timeline, timeline?.width, timeline?.height])

  // Composite the current frame. A live overlay gesture substitutes a patched
  // timeline (clip's in-flight transform / keyframe) for this frame only; an armed
  // sampler disables the target's chroma effect the same way.
  useEffect(() => {
    const canvas = canvasRef.current
    const doc = snapshot?.doc
    if (!canvas || !doc || !timeline) return
    const seq = ++sequence.current
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    let renderTimeline = overlay
      ? applyOverlayOverride(timeline, overlay, Math.round(playhead))
      : timeline
    if (chromaSampling) renderTimeline = applyChromaArmPatch(renderTimeline, chromaSampling)
    void compositeInto({
      doc,
      timeline: renderTimeline,
      frame: Math.round(playhead),
      ctx,
      outW: canvas.width,
      outH: canvas.height,
      grid
    })
      .then(() => setFailed(false))
      .catch(() => {
        if (seq === sequence.current) setFailed(true)
      })
    void syncAudio(timeline, Math.round(playhead), playing)
  }, [snapshot, timeline, playhead, grid, playing, activeTimelineId, overlay, chromaSampling])

  // Mute + live-mode flags.
  useEffect(() => {
    media.muted = muted
    media.applyMute()
  }, [muted])

  // Scrub audio — grains while `scrubbing` is true and the playhead moves (the
  // preview strip above and the timeline ruler both set it), plus the step keys'
  // audible grains through `scrubStepGrain`. `Preview` is the editor's single
  // mount point, so this runs exactly once per window.
  useEffect(() => attachScrubAudio(), [])

  // Denoise bakes — `enhancePendingDenoises()` after every timeline change, so an
  // opened project or an agent's `denoise_audio` call starts its bake unprompted
  // (the original's `VideoProject` / `ToolExecutor+Denoise` funnel into the same
  // call). `Preview` is that same single mount point.
  useEffect(() => attachDenoise(), [])

  // The clock.
  useEffect(() => {
    media.live = playing
    if (!playing) {
      media.pauseAll()
      return
    }
    let raf = 0
    let last = performance.now()
    const tick = (): void => {
      const now = performance.now()
      const dt = (now - last) / 1000
      last = now
      const fps = timeline?.fps || 30
      const next = useStore.getState().playhead + dt * fps
      if (next >= totalFrames) {
        setPlayhead(Math.max(0, totalFrames - 1))
        setPlaying(false)
        return
      }
      setPlayhead(next)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      media.live = false
      media.pauseAll()
    }
  }, [playing, timeline, totalFrames, setPlayhead, setPlaying])

  const hasClips = !!timeline?.tracks.some((t) => t.clips.length > 0)
  const lastFrame = Math.max(0, totalFrames - 1)
  const fps = timeline?.fps || 30
  const slipPreview = useStore((s) => s.slipPreview)

  return (
    <div className="preview">
      <div className="preview-stage">
        <canvas ref={canvasRef} className="preview-canvas" />
        {!hasClips && (
          <div className="preview-empty">
            <strong>{tx('Empty timeline')}</strong>
            <span>{tx('Import media on the left, then drop it onto a track — or let an MCP agent do it.')}</span>
          </div>
        )}
        {failed && (
          <div className="preview-empty">
            <strong>{tx('Preview failed')}</strong>
            <span>{tx('The frame could not be composited. Check the main-process log.')}</span>
          </div>
        )}
        {/* Tool overlay (transform box + click-to-select) sits above the canvas and
            placeholders, under the slip two-up — the original's ZStack order. */}
        <PreviewOverlay canvasRef={canvasRef} onOverride={setOverlay} />
        {slipPreview && <SlipTwoUp state={slipPreview} fps={fps} />}
      </div>
      <PreviewScrubBar totalFrames={totalFrames} />
      <div className="preview-bar">
        {/* `PreviewTimecodeText` — now / duration, 11 px monospaced, amber over secondary. */}
        <span className="timecode">
          <span className="tc-now">{formatTimecode(playhead, fps)}</span>
          <span className="tc-sep"> / </span>
          <span className="tc-total">{formatTimecode(totalFrames, fps)}</span>
        </span>
        {/* `transportButtons` — five 28 × 28 icon buttons, centred in the row. */}
        <div className="preview-transport">
          <Tr label={tx('Go to Start')} onClick={() => setPlayhead(0)} disabled={!hasClips}>
            {glyph('M6 5h2.4v14H6zM19.6 5.4v13.2L8.4 12z')}
          </Tr>
          <Tr label={tx('Step Backward')} onClick={() => runAction('stepBack')} disabled={!hasClips}>
            {glyph('M17 5.4v13.2L7 12z')}
          </Tr>
          <Tr label={playing ? tx('Pause') : tx('Play')} onClick={() => setPlaying(!playing)} disabled={!hasClips}>
            {playing ? glyph('M7.5 5h3.4v14H7.5zM13.1 5h3.4v14h-3.4z') : glyph('M8 5.2v13.6L19 12z')}
          </Tr>
          <Tr label={tx('Step Forward')} onClick={() => runAction('stepForward')} disabled={!hasClips}>
            {glyph('M7 5.4v13.2L17 12z')}
          </Tr>
          <Tr label={tx('Go to End')} onClick={() => setPlayhead(lastFrame)} disabled={!hasClips}>
            {glyph('M15.6 5h2.4v14h-2.4zM4.4 5.4v13.2L15.6 12z')}
          </Tr>
        </div>
        <div className="preview-accessory">
          <button
            className={`btn ${muted ? 'active' : ''}`}
            onClick={() => useStore.getState().setMuted(!muted)}
            title={tx('Mute preview')}
          >
            {muted ? tx('Muted') : tx('Sound')}
          </button>
          <button
            className={`btn ${grid ? 'active' : ''}`}
            onClick={() => useStore.getState().setGrid(!grid)}
            title={tx('Rule-of-thirds grid')}
          >
            {tx('Grid')}
          </button>
          <span className="preview-meta">
            {timeline ? `${timeline.width}×${timeline.height} · ${timeline.fps} fps · ${totalFrames} frames` : ''}
          </span>
        </div>
      </div>
    </div>
  )
}
