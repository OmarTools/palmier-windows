/**
 * The caption preview overlay — port of `MediaPanel/CaptionsTab/CaptionPreviewOverlay.swift`
 * plus `CaptionPreviewRender`, the third branch of the preview chain (chroma > crop >
 * caption > transform).
 *
 * While the Captions tab publishes a configuration and its Preview switch is on, the
 * canvas shows the sample line ("Captions will look like this") styled exactly as
 * Generate will write it: rasterized through the same `rasterizeText` the compositor
 * uses, centered on the stored caption center, snapped guides when the center sits on
 * the canvas axis, a drag target that rewrites the center, and a "Preview" tag. The
 * animation loops at 30 fps through `captionLoopFrames(preset)` frames — frame 0 when
 * the preset is off, matching Swift's `TimelineView(.animation(minimumInterval: 1/30))`.
 *
 * Click-to-select is suppressed while this branch is up (the tap guard in
 * `PreviewOverlay`), exactly like `PreviewContainerView`'s `allowsHitTesting(
 * captionPreview == nil)` on its `SpatialTapGesture`.
 */
import { useEffect, useRef, useState } from 'react'
import type { Clip, TextAnimationPreset } from '@shared/model'
import { makeClip } from '@shared/model'
import { naturalTextSize } from '@shared/textmetrics'
import { rasterizeText, realLine } from './text'
import { t } from './i18n'
import { useStore, type CaptionPreviewConfig } from './store'

/**
 * `CaptionPreviewRender.loopFrames` — 28 frames for the plain entrances
 * (none/popIn/slideUp, and the port's fadeIn/zoomIn alongside them), 54 otherwise:
 * the per-word staggers need the longer loop to finish before it wraps.
 */
export function captionLoopFrames(preset: TextAnimationPreset): number {
  return preset === 'none' || preset === 'popIn' || preset === 'slideUp' || preset === 'fadeIn' || preset === 'zoomIn'
    ? 28
    : 54
}

/** `CaptionPreviewPlacement.snappedCoordinate` — snap to the canvas center axis. */
export function snapCaptionCenter(v: number): number {
  if (!Number.isFinite(v)) return 0.5
  return Math.abs(v - 0.5) < 0.02 ? 0.5 : v
}

/** The drag target's minimum grab box — `AppTheme.IconSize.xl`. */
const MIN_GRAB = 30

export function CaptionPreviewOverlay(props: {
  config: CaptionPreviewConfig
  /** The pv box in CSS px — the overlay root's size, which this layer fills. */
  size: { w: number; h: number }
  canvasW: number
  canvasH: number
}): JSX.Element | null {
  const { config, size, canvasW, canvasH } = props
  const setCenter = useStore((s) => s.setCaptionPreviewCenter)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  // The center is read by every animation tick; dragging must not restart the loop.
  const centerRef = useRef(config.center)
  centerRef.current = config.center
  const drawRef = useRef<((rel: number) => void) | null>(null)
  const [grabbing, setGrabbing] = useState(false)
  const dragRef = useRef<{ cx: number; cy: number; x: number; y: number } | null>(null)

  const natural = naturalTextSize(config.text, config.style, canvasW * 0.9, canvasH, realLine(config.style))

  useEffect(() => {
    const c = canvasRef.current
    if (!c) return
    const ctx = c.getContext('2d')
    if (!ctx) return
    // `CaptionPreviewRender.clip` — the synthetic text clip whose transform centers the
    // natural box (width/height = natural/canvas, as the compositor maps it).
    const clip: Clip = makeClip({
      id: 'caption-preview',
      mediaRef: '',
      startFrame: 0,
      durationFrames: captionLoopFrames(config.preset),
      mediaType: 'text',
      sourceClipType: 'text',
      textContent: config.text,
      textStyle: config.style,
      transform: {
        centerX: 0.5,
        centerY: 0.5,
        width: natural.width / canvasW,
        height: natural.height / canvasH,
        rotation: 0,
        rotationX: 0,
        rotationY: 0,
        flipHorizontal: false,
        flipVertical: false
      },
      textAnimation: { preset: config.preset, perWordFrames: 6, highlight: config.highlight }
    })
    const draw = (rel: number): void => {
      const r = rasterizeText(clip, canvasW, canvasH, { relFrame: rel })
      ctx.clearRect(0, 0, c.width, c.height)
      if (!r) return
      const center = centerRef.current
      const x = (canvasW - r.w) / 2 + (center.x - 0.5) * canvasW
      const y = (canvasH - r.h) / 2 + (center.y - 0.5) * canvasH
      ctx.drawImage(r.canvas, x, y)
    }
    drawRef.current = draw
    if (config.preset === 'none') {
      draw(0)
      return () => {
        drawRef.current = null
      }
    }
    const loop = captionLoopFrames(config.preset)
    const started = performance.now()
    let raf = 0
    let last = -1
    const tick = (): void => {
      const f = Math.floor(((performance.now() - started) / 1000) * 30) % loop
      if (f !== last) {
        last = f
        draw(f)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      drawRef.current = null
    }
  }, [config.preset, config.text, config.style, config.highlight, natural.width, natural.height, canvasW, canvasH])

  // A center edit while the preset is off has no loop tick to pick it up — redraw here.
  useEffect(() => {
    if (config.preset === 'none') drawRef.current?.(0)
  }, [config.center, config.preset])

  if (!(size.w > 0) || !(size.h > 0)) return null

  const onDown = (e: React.PointerEvent): void => {
    dragRef.current = { cx: e.clientX, cy: e.clientY, x: config.center.x, y: config.center.y }
    try {
      ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    } catch {
      /* pointer capture unavailable */
    }
    setGrabbing(true)
  }
  const onMove = (e: React.PointerEvent): void => {
    const d = dragRef.current
    if (!d) return
    // `CaptionPreviewPlacement.movedCenter` — translation over the pv box, snapped.
    setCenter({
      x: snapCaptionCenter(d.x + (e.clientX - d.cx) / size.w),
      y: snapCaptionCenter(d.y + (e.clientY - d.cy) / size.h)
    })
  }
  const onUp = (e: React.PointerEvent): void => {
    if (!dragRef.current) return
    onMove(e) // Swift recomputes on ended too — the release pixel counts.
    dragRef.current = null
    setGrabbing(false)
  }

  return (
    <div className="cap-layer">
      {/* Center guides: accent timecode hairline while the center sits on an axis. */}
      {config.center.x === 0.5 && <span className="cap-guide cap-guide-v" />}
      {config.center.y === 0.5 && <span className="cap-guide cap-guide-h" />}
      <canvas ref={canvasRef} className="cap-canvas" width={canvasW} height={canvasH} />
      <div
        className={`cap-drag${grabbing ? ' grabbing' : ''}`}
        style={{
          left: `${config.center.x * 100}%`,
          top: `${config.center.y * 100}%`,
          width: Math.max(MIN_GRAB, (natural.width / canvasW) * size.w),
          height: Math.max(MIN_GRAB, (natural.height / canvasH) * size.h)
        }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      />
      <span className="cap-tag">
        <svg viewBox="0 0 14 12" width="11" height="9.5" aria-hidden="true">
          <path
            d="M1 2.2C1 1.5 1.6 1 2.2 1h9.6c.7 0 1.2.5 1.2 1.2v5.4c0 .7-.5 1.2-1.2 1.2H6.6L3.7 11.3V8.8H2.2C1.6 8.8 1 8.3 1 7.6V2.2z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            strokeLinejoin="round"
          />
          <path d="M3.6 4.1h6.8M3.6 6.3h4.4" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
        </svg>
        {t('Preview')}
      </span>
    </div>
  )
}
