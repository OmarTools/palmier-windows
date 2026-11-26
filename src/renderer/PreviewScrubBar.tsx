/**
 * PreviewScrubBar — the preview panel's scrub strip.
 *
 * Port of `PreviewContainerView.scrubBar`: a 12 px hit strip over a 3 px capsule (4 px
 * and a 10 px thumb while hovered or dragged), progress and thumb in the accent's
 * primary, `cursor: pointer`. It is *not* a slider control — it has no keyboard of its
 * own, exactly as the original's `DragGesture(minimumDistance: 0)` doesn't: a plain
 * press seeks, and the frame map is the same clamped linear
 * `fraction × frames` the Swift side uses (`scrubFrame`).
 *
 * Drag protocol, copied from `beginScrubIfNeeded` / `finishScrub`: remember whether the
 * clock was running, pause, move the playhead on every move (the compositor re-renders,
 * the audio path re-seeks, and `scrubAudio.ts` plays a grain per moved frame — together
 * this build's `.interactiveScrub`), and on release resume what was playing.
 */
import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useStore } from './store'
import { t } from './i18n'

export function PreviewScrubBar(props: {
  totalFrames: number
  /** Controlled frame for a media-asset source tab; omitted = the timeline playhead. */
  frame?: number
  /** `seek` for a source tab; omitted = the store's timeline playhead. */
  onSeek?: (frame: number) => void
  /** Called on press; returns whether its own clock was running (so it can resume). */
  onScrubStart?: () => boolean
  /** Called on release with the value `onScrubStart` returned. */
  onScrubEnd?: (wasPlaying: boolean) => void
}): JSX.Element {
  const { totalFrames, frame, onSeek, onScrubStart, onScrubEnd } = props
  const storePlayhead = useStore((s) => s.playhead)
  const scrubbing = useStore((s) => s.scrubbing)
  const [hovered, setHovered] = useState(false)
  const barRef = useRef<HTMLDivElement>(null)
  const wasPlaying = useRef(false)
  const playhead = frame ?? storePlayhead
  const seek = onSeek ?? ((f: number) => useStore.getState().setPlayhead(f))

  /** The last frame the bar can reach — the clock stops at `totalFrames - 1`. */
  const lastFrame = Math.max(0, totalFrames - 1)
  const progress = totalFrames > 1 ? Math.max(0, Math.min(1, playhead / lastFrame)) : 0

  const frameAt = (clientX: number): number => {
    const el = barRef.current
    if (!el) return 0
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return 0
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return Math.round(fraction * lastFrame)
  }

  const onDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    const el = barRef.current
    // Synthetic pointers (the PALMIER_SHOT harness) have no pointer to capture; the
    // listeners below are on the element itself and need neither.
    try {
      el?.setPointerCapture(e.pointerId)
    } catch {
      /* nothing to capture */
    }
    const s = useStore.getState()
    wasPlaying.current = onScrubStart ? onScrubStart() : s.playing
    if (!onScrubStart && wasPlaying.current) s.setPlaying(false)
    s.setScrubbing(true)
    seek(frameAt(e.clientX))
  }

  const onMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const s = useStore.getState()
    if (!s.scrubbing) return
    seek(frameAt(e.clientX))
  }

  const onUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const s = useStore.getState()
    if (!s.scrubbing) return
    seek(frameAt(e.clientX))
    s.setScrubbing(false)
    if (onScrubEnd) onScrubEnd(wasPlaying.current)
    else if (wasPlaying.current) s.setPlaying(true)
  }

  return (
    <div
      ref={barRef}
      className={`preview-scrub${scrubbing ? ' scrubbing' : ''}${hovered ? ' hovered' : ''}`}
      role="slider"
      aria-label={t('Scrub to frame')}
      aria-valuemin={0}
      aria-valuemax={lastFrame}
      aria-valuenow={Math.round(playhead)}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <span className="scrub-track" />
      <span className="scrub-progress" style={{ width: `${progress * 100}%` }} />
      <span className="scrub-thumb" style={{ left: `${progress * 100}%` }} />
    </div>
  )
}
