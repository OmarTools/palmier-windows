/**
 * Preview — the tab strip, the canvas compositor host, the playback clock, the scrub
 * bar under it (`PreviewScrubBar`), the transport row, and the slip two-up that covers
 * the canvas while a slip drag is out.
 *
 * One rAF-driven render path serves the on-screen canvas; the MCP frame bridge
 * (`render:frame`) composites through the very same `compositeInto` into an
 * off-screen canvas, so what `inspect_timeline` returns is what you see here.
 *
 * The tab strip is `PreviewContainerView.tabBar`: the timeline is one tab, every media
 * tile can open a source tab beside it, and the transport drives `sourcePlayhead`
 * instead of the timeline playhead while a source tab is active. Images show the file
 * plus the image settings bar; subtitles show their cue list; everything else gets the
 * canvas stage, guides and the full transport.
 */
import { useEffect, useRef, useState } from 'react'
import { clipEnd, type MediaManifestEntry, type Timeline } from '@shared/model'
import { useStore, useTimeline, timelineFrames } from './store'
import { compositeInto, sourceSeconds, volumeAt } from './compositor'
import { media } from './media'
import { runAction } from './actions'
import { formatTimecode } from './timecode'
import { t as tx } from './i18n'
import { PreviewScrubBar } from './PreviewScrubBar'
import { BarMenu, BarMenuItem } from './PreviewBarMenu'
import { attachScrubAudio } from './scrubAudio'
import { attachDenoise, denoise, denoiseAmountOf } from './denoiseAudio'
import { PreviewOverlay, applyChromaArmPatch, applyOverlayOverride, type OverlayOverride } from './PreviewOverlay'
import { SlipTwoUp } from './SlipTwoUp'
import { CanvasGuides, GuidesMenu, EMPTY_OVERLAYS, type CanvasOverlayState } from './CanvasGuides'
import { PreviewTabs } from './PreviewTabs'
import { MediaPreview } from './MediaPreview'
import { SubtitlePreview } from './SubtitlePreview'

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
async function syncAudio(timeline: Timeline, frame: number, playing: boolean, rate: number): Promise<void> {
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
      el.playbackRate = rate
      if (wetEl) {
        wetEl.volume = Math.max(0, Math.min(1, wetGain))
        wetEl.playbackRate = rate
      }
      // `PreviewPlaybackRate.allowsAudioMetering` — above 2× the player runs silent,
      // exactly as AVPlayer does for the original's 4× / 10× rates.
      const audible =
        playing && !media.muted && !trackMuted && rate <= 2 && (dryGain > 0 || wetGain > 0)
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

type MediaKind = 'video' | 'audio' | 'image' | 'subtitle' | 'other'

const kindOf = (entry: MediaManifestEntry | null): MediaKind => {
  const type = entry?.type as string | undefined
  return type === 'video' || type === 'audio' || type === 'image' || type === 'subtitle' ? type : 'other'
}

export function Preview(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sequence = useRef(0)
  const snapshot = useStore((s) => s.snapshot)
  const activeTimelineId = useStore((s) => s.activeTimelineId)
  const playhead = useStore((s) => s.playhead)
  const playing = useStore((s) => s.playing)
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
  // Canvas viewing overlays — `PreviewContainerView`'s local `canvasOverlays` state
  // (grid / safe zones / format references). Never part of the composited frame.
  const [overlays, setOverlays] = useState<CanvasOverlayState>(EMPTY_OVERLAYS)
  // Playback rate — `PreviewPlaybackRate` (0.5× … 10×), shared by both transports.
  const [rate, setRate] = useState(1)
  // Canvas zoom/offset — `EditorViewModel.canvasZoom` / `canvasOffset`. View-only:
  // the compositor always renders at timeline size.
  const stageRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 })
  const viewRef = useRef(view)
  useEffect(() => {
    viewRef.current = view
  }, [view])
  const [capturing, setCapturing] = useState(false)

  // --- preview tabs ---------------------------------------------------------
  const previewTabs = useStore((s) => s.previewTabs)
  const activePreviewTabId = useStore((s) => s.activePreviewTabId)
  const sourcePlayhead = useStore((s) => s.sourcePlayhead)
  const sourcePlaying = useStore((s) => s.sourcePlaying)
  const activeTab = previewTabs.find((t) => t.id === activePreviewTabId) ?? previewTabs[0]
  const mediaRef = activeTab?.mediaRef ?? null
  const mediaEntry = mediaRef ? snapshot?.manifest.entries.find((e) => e.id === mediaRef) ?? null : null
  const isTimeline = mediaRef === null
  const kind = kindOf(mediaEntry)
  const isSubtitle = !isTimeline && kind === 'subtitle'
  const isImage = !isTimeline && kind === 'image'
  const isVideo = !isTimeline && kind === 'video'
  const mediaTargetRef = useRef<HTMLDivElement>(null)
  const mediaElRef = useRef<HTMLMediaElement | null>(null)

  const totalFrames = timelineFrames(timeline)
  const fps = timeline?.fps || 30
  const sourceFrames = mediaEntry
    ? Math.max(1, Math.round(Math.max(0, mediaEntry.duration) * fps))
    : 0

  // Canvas backing resolution follows the timeline aspect. `activePreviewTabId` is a
  // dependency because the canvas element unmounts while a source tab is shown.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !timeline || !isTimeline) return
    const scale = Math.min(1, MAX_PREVIEW_WIDTH / Math.max(1, timeline.width))
    canvas.width = Math.max(1, Math.round(timeline.width * scale))
    canvas.height = Math.max(1, Math.round(timeline.height * scale))
  }, [timeline, timeline?.width, timeline?.height, isTimeline, activePreviewTabId])

  // Composite the current frame. A live overlay gesture substitutes a patched
  // timeline (clip's in-flight transform / keyframe) for this frame only; an armed
  // sampler disables the target's chroma effect the same way.
  useEffect(() => {
    const canvas = canvasRef.current
    const doc = snapshot?.doc
    if (!canvas || !doc || !timeline || !isTimeline) return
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
      grid: false
    })
      .then(() => setFailed(false))
      .catch(() => {
        if (seq === sequence.current) setFailed(true)
      })
    void syncAudio(timeline, Math.round(playhead), playing, rate)
  }, [snapshot, timeline, playhead, playing, rate, activeTimelineId, overlay, chromaSampling, isTimeline, activePreviewTabId])

  // Mute + live-mode flags.
  useEffect(() => {
    media.muted = muted
    media.applyMute()
  }, [muted])

  // Every tab switch pauses both clocks and cancels an armed key sampler —
  // `activateTab` pauses, and `PreviewContainerView` cancels chroma sampling.
  useEffect(() => {
    const s = useStore.getState()
    s.setPlaying(false)
    s.setSourcePlaying(false)
    s.setChromaSampling(null)
    setOverlay(null)
    // `PreviewOverlay` is unmounted on source tabs; clear any gesture override.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePreviewTabId])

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

  // The timeline clock.
  useEffect(() => {
    if (!isTimeline) return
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
      const next = useStore.getState().playhead + dt * fps * rate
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
  }, [playing, timeline, totalFrames, rate, setPlayhead, setPlaying, isTimeline, fps])

  // The source clock — a media tab's own transport. The element is the clock; the
  // store frame is its readout, so a codec that stops early cannot outrun us.
  useEffect(() => {
    if (isTimeline || !mediaEntry || isSubtitle || isImage) return
    const el = mediaElRef.current
    if (!el) return
    el.muted = muted
    el.playbackRate = Math.min(16, Math.max(0.0625, rate))
    if (!sourcePlaying) {
      el.pause()
      return
    }
    void el.play().catch(() => useStore.getState().setSourcePlaying(false))
    let raf = 0
    const tick = (): void => {
      if (!mediaElRef.current) return
      const duration =
        Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Math.max(0, mediaEntry.duration)
      if (el.currentTime >= duration - 1e-3) {
        useStore.getState().setSourcePlayhead(Math.round(duration * fps))
        useStore.getState().setSourcePlaying(false)
        return
      }
      useStore.getState().setSourcePlayhead(el.currentTime * fps)
      if (useStore.getState().sourcePlaying) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      el.pause()
    }
  }, [isTimeline, mediaEntry?.id, sourcePlaying, rate, muted, fps, isSubtitle, isImage])

  // A seek while paused lands on the element immediately (scrubbing included).
  useEffect(() => {
    if (isTimeline || sourcePlaying || !mediaEntry) return
    const el = mediaElRef.current
    if (!el) return
    const duration =
      Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Math.max(0, mediaEntry.duration)
    const t = Math.min(duration, sourcePlayhead / Math.max(1, fps))
    if (Math.abs(el.currentTime - t) > 0.02) el.currentTime = t
  }, [sourcePlayhead, sourcePlaying, isTimeline, mediaEntry?.id, fps])

  // Ctrl+scroll canvas zoom — `PreviewNSView.scrollWheel`'s cmd+scroll path:
  // exponential in the wheel delta, anchored at the pointer, clamped 0.1×–8×,
  // and the offset resets whenever the canvas is back at (or below) fit.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const rect = stage.getBoundingClientRect()
      const px = e.clientX - rect.left - rect.width / 2
      const py = e.clientY - rect.top - rect.height / 2
      const sensitivity = e.deltaMode === 0 ? 0.005 : 0.05
      const old = viewRef.current
      const next = Math.min(8, Math.max(0.1, old.zoom * Math.exp(-e.deltaY * sensitivity)))
      if (Math.abs(next - old.zoom) < 1e-4) return
      if (next <= 1) {
        setView({ zoom: next, x: 0, y: 0 })
        return
      }
      const k = next / old.zoom
      setView({ zoom: next, x: px + k * (old.x - px), y: py + k * (old.y - py) })
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [])

  const captureCurrentFrame = async (): Promise<void> => {
    if (capturing) return
    setCapturing(true)
    try {
      const sourceSecondsNow = sourcePlayhead / Math.max(1, fps)
      const res = isTimeline
        ? await useStore.getState().run('capture_frame', { timelineFrame: Math.round(playhead) })
        : mediaEntry
          ? await useStore.getState().run('capture_frame', {
              mediaRef: mediaEntry.id,
              sourceSeconds: sourceSecondsNow
            })
          : null
      if (res) {
        let name = ''
        try {
          name = (JSON.parse(res.text) as { name?: string }).name ?? ''
        } catch {
          // a receipt we cannot read still captured the frame
        }
        useStore.getState().notify(name ? `Captured ${name}` : 'Frame captured to Media')
      }
    } finally {
      setCapturing(false)
    }
  }

  const pickZoom = (zoom: number): void => {
    setView((v) => ({ zoom, x: zoom <= 1 ? 0 : v.x, y: zoom <= 1 ? 0 : v.y }))
  }
  const zoomLabel = Math.abs(view.zoom - 1) < 0.01 ? tx('Fit') : `${Math.round(view.zoom * 100)}%`

  const seekSource = (frame: number): void => {
    const s = useStore.getState()
    s.setSourcePlaying(false)
    s.setSourcePlayhead(Math.max(0, Math.min(sourceFrames, frame)))
  }

  const hasClips = !!timeline?.tracks.some((t) => t.clips.length > 0)
  const lastFrame = Math.max(0, totalFrames - 1)
  const slipPreview = useStore((s) => s.slipPreview)
  const transportEnabled = isTimeline ? hasClips : !!mediaEntry && !isImage && !isSubtitle
  const canCapture = isTimeline || isVideo
  const shownPlaying = isTimeline ? playing : sourcePlaying
  const shownFrame = isTimeline ? playhead : sourcePlayhead
  const shownFrames = isTimeline ? totalFrames : sourceFrames

  return (
    <div className="preview">
      <PreviewTabs />
      {isSubtitle ? (
        mediaEntry ? (
          <SubtitlePreview mediaRef={mediaEntry.id} />
        ) : (
          <div className="preview-subtitle-empty">
            <span className="preview-subtitle-glyph" aria-hidden="true">
              💬
            </span>
            <span>{tx('Subtitle file is unavailable.')}</span>
          </div>
        )
      ) : (
        <>
          <div className="preview-stage" ref={stageRef}>
            {isTimeline ? (
              <>
                <canvas
                  ref={canvasRef}
                  className="preview-canvas"
                  style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}
                />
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
                <CanvasGuides targetRef={canvasRef} state={overlays} />
                <PreviewOverlay canvasRef={canvasRef} onOverride={setOverlay} />
                {slipPreview && <SlipTwoUp state={slipPreview} fps={fps} />}
              </>
            ) : mediaEntry ? (
              <>
                <MediaPreview
                  entry={mediaEntry}
                  frame={Math.round(sourcePlayhead)}
                  fps={fps}
                  zoom={view.zoom}
                  fallbackAspect={timeline ? timeline.width / Math.max(1, timeline.height) : 16 / 9}
                  targetRef={mediaTargetRef}
                  mediaElRef={mediaElRef}
                />
                <CanvasGuides targetRef={mediaTargetRef} state={overlays} />
              </>
            ) : (
              <div className="preview-empty">
                <strong>{tx('Media unavailable')}</strong>
                <span>{tx('This preview tab’s asset is no longer in the library.')}</span>
              </div>
            )}
          </div>
          {isImage ? (
            <div className="preview-bar preview-bar-image">
              <span className="preview-meta">
                {mediaEntry ? `${mediaEntry.name} · ${mediaEntry.sourceWidth ?? '?'}×${mediaEntry.sourceHeight ?? '?'}` : ''}
              </span>
              <div className="preview-accessory">
                <GuidesMenu state={overlays} onChange={setOverlays} />
                <BarMenu label={zoomLabel} title="Canvas Zoom">
                  {(close) => (
                    <>
                      {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((z) => (
                        <BarMenuItem
                          key={z}
                          label={z === 1 ? tx('Fit') : `${Math.round(z * 100)}%`}
                          selected={Math.abs(view.zoom - z) < 0.01}
                          onClick={() => {
                            pickZoom(z)
                            close()
                          }}
                        />
                      ))}
                    </>
                  )}
                </BarMenu>
              </div>
            </div>
          ) : (
            <>
              <PreviewScrubBar
                totalFrames={isTimeline ? totalFrames : sourceFrames}
                {...(isTimeline
                  ? {}
                  : {
                      frame: sourcePlayhead,
                      onSeek: seekSource,
                      onScrubStart: () => {
                        const was = sourcePlaying
                        if (was) useStore.getState().setSourcePlaying(false)
                        return was
                      },
                      onScrubEnd: (was: boolean) => {
                        if (was) useStore.getState().setSourcePlaying(true)
                      }
                    })}
              />
              <div className="preview-bar">
                {/* `PreviewTimecodeText` — now / duration, 11 px monospaced, amber over secondary. */}
                <span className="timecode">
                  <span className="tc-now">{formatTimecode(shownFrame, fps)}</span>
                  <span className="tc-sep"> / </span>
                  <span className="tc-total">{formatTimecode(shownFrames, fps)}</span>
                </span>
                {/* `transportButtons` — five 28 × 28 icon buttons, centred in the row. */}
                <div className="preview-transport">
                  <Tr
                    label={tx('Go to Start')}
                    onClick={() => (isTimeline ? setPlayhead(0) : seekSource(0))}
                    disabled={!transportEnabled}
                  >
                    {glyph('M6 5h2.4v14H6zM19.6 5.4v13.2L8.4 12z')}
                  </Tr>
                  <Tr
                    label={tx('Step Backward')}
                    onClick={() =>
                      isTimeline ? runAction('stepBack') : seekSource(Math.round(sourcePlayhead) - 1)
                    }
                    disabled={!transportEnabled}
                  >
                    {glyph('M17 5.4v13.2L7 12z')}
                  </Tr>
                  <Tr
                    label={shownPlaying ? tx('Pause') : tx('Play')}
                    onClick={() => {
                      if (isTimeline) setPlaying(!playing)
                      else useStore.getState().setSourcePlaying(!sourcePlaying)
                    }}
                    disabled={!transportEnabled}
                  >
                    {shownPlaying ? glyph('M7.5 5h3.4v14H7.5zM13.1 5h3.4v14h-3.4z') : glyph('M8 5.2v13.6L19 12z')}
                  </Tr>
                  <Tr
                    label={tx('Step Forward')}
                    onClick={() =>
                      isTimeline ? runAction('stepForward') : seekSource(Math.round(sourcePlayhead) + 1)
                    }
                    disabled={!transportEnabled}
                  >
                    {glyph('M7 5.4v13.2L17 12z')}
                  </Tr>
                  <Tr
                    label={tx('Go to End')}
                    onClick={() => (isTimeline ? setPlayhead(lastFrame) : seekSource(sourceFrames))}
                    disabled={!transportEnabled}
                  >
                    {glyph('M15.6 5h2.4v14h-2.4zM4.4 5.4v13.2L15.6 12z')}
                  </Tr>
                </div>
                <div className="preview-accessory">
                  {canCapture && (
                    <button
                      className="btn icon-btn"
                      onClick={() => void captureCurrentFrame()}
                      disabled={!transportEnabled || capturing}
                      title={tx('Capture Frame to Media')}
                      aria-label={tx('Capture Frame to Media')}
                    >
                      {glyph('M4.5 7.5h3.2l1.5-2h5.6l1.5 2h3.2v11h-15zM12 9.4a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8z')}
                    </button>
                  )}
                  <GuidesMenu state={overlays} onChange={setOverlays} />
                  <BarMenu label={`${rate}×`} title="Playback Speed">
                    {(close) => (
                      <>
                        {[0.5, 0.75, 1, 1.5, 2, 4, 10].map((r) => (
                          <BarMenuItem
                            key={r}
                            label={`${r}×`}
                            selected={rate === r}
                            onClick={() => {
                              setRate(r)
                              close()
                            }}
                          />
                        ))}
                      </>
                    )}
                  </BarMenu>
                  <BarMenu label={zoomLabel} title="Canvas Zoom">
                    {(close) => (
                      <>
                        {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((z) => (
                          <BarMenuItem
                            key={z}
                            label={z === 1 ? tx('Fit') : `${Math.round(z * 100)}%`}
                            selected={Math.abs(view.zoom - z) < 0.01}
                            onClick={() => {
                              pickZoom(z)
                              close()
                            }}
                          />
                        ))}
                      </>
                    )}
                  </BarMenu>
                  <button
                    className={`btn ${muted ? 'active' : ''}`}
                    onClick={() => useStore.getState().setMuted(!muted)}
                    title={tx('Mute preview')}
                  >
                    {muted ? tx('Muted') : tx('Sound')}
                  </button>
                  <span className="preview-meta">
                    {isTimeline
                      ? timeline
                        ? `${timeline.width}×${timeline.height} · ${timeline.fps} fps · ${totalFrames} frames`
                        : ''
                      : mediaEntry
                        ? `${kind} · ${sourceFrames} frames`
                        : ''}
                  </span>
                </div>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
