/**
 * SlipTwoUp — the two-up viewer that fills the canvas while a slip drag is out.
 *
 * Port of `SlipTwoUpView`: black stage, two equal panes with a 2 px gutter, each
 * aspect-fitting the clip's new **first** (`Start`) and **last** (`End`) source frame
 * under a chip of `FontSize.xs` label + monospaced timecode. Hit testing is off — it is
 * a pure overlay over the compositor canvas, and it disappears the moment the drag
 * commits or Escape cancels it (Swift clears `slipPreview` at both).
 *
 * Decode deliberately uses a `<video>` element *of its own*: `AVAssetImageGenerator`
 * never disturbs the player, and neither may this — seeking the shared element would
 * pull the frame out from under the compositor drawing the canvas behind the overlay.
 * Redraw is polled at the original's `Anim.slipPreviewRefresh` (67 ms ≈ 15 fps), and a
 * decode that comes back empty keeps the last good image, as `SlipFrameLoader` does.
 */
import { useEffect, useRef } from 'react'
import { formatTimecode } from './timecode'
import { media } from './media'
import type { SlipPreviewState } from './store'
import { t } from './i18n'

/** `AppTheme.Anim.slipPreviewRefresh`. */
const REFRESH_MS = 67

function Pane(props: { mediaRef: string; frame: number; label: string; fps: number }): JSX.Element {
  const { mediaRef, frame, label, fps } = props
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const wantRef = useRef(frame)
  const busyRef = useRef(false)
  const drawnRef = useRef<number | null>(null)
  wantRef.current = frame

  useEffect(() => {
    let alive = true

    const draw = async (): Promise<void> => {
      if (!alive || busyRef.current) return
      const target = wantRef.current
      if (drawnRef.current === target) return
      busyRef.current = true
      try {
        const url = await media.url(mediaRef)
        if (!url || !alive) return
        let video = videoRef.current
        if (!video) {
          const el = document.createElement('video')
          el.preload = 'auto'
          el.muted = true
          el.playsInline = true
          el.crossOrigin = 'anonymous'
          el.src = url
          videoRef.current = el
          video = el
          await new Promise<void>((resolve) => {
            const done = (): void => {
              el.removeEventListener('loadeddata', done)
              el.removeEventListener('error', done)
              resolve()
            }
            el.addEventListener('loadeddata', done)
            el.addEventListener('error', done)
            setTimeout(done, 4000)
          })
        }
        if (!alive || video.readyState < 2) return
        const seconds = Math.max(0, target) / Math.max(1, fps)
        if (Math.abs(video.currentTime - seconds) > 1 / 240) {
          await new Promise<void>((resolve) => {
            const done = (): void => {
              video.removeEventListener('seeked', done)
              resolve()
            }
            video.addEventListener('seeked', done)
            video.currentTime = seconds
            setTimeout(done, 600)
          })
        }
        const canvas = canvasRef.current
        const ctx = canvas?.getContext('2d')
        if (!alive || !canvas || !ctx || video.videoWidth < 1) return
        if (canvas.clientWidth > 0 && canvas.clientHeight > 0 &&
            (canvas.width !== canvas.clientWidth || canvas.height !== canvas.clientHeight)) {
          canvas.width = canvas.clientWidth
          canvas.height = canvas.clientHeight
        }
        const scale = Math.min(canvas.width / video.videoWidth, canvas.height / video.videoHeight)
        const dw = Math.round(video.videoWidth * scale)
        const dh = Math.round(video.videoHeight * scale)
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        ctx.drawImage(
          video,
          Math.round((canvas.width - dw) / 2),
          Math.round((canvas.height - dh) / 2),
          dw,
          dh
        )
        drawnRef.current = target
      } finally {
        busyRef.current = false
      }
    }

    const tick = (): void => {
      void draw()
    }
    tick()
    const timer = window.setInterval(tick, REFRESH_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [mediaRef, fps])

  return (
    <div className="two-up-pane">
      <canvas ref={canvasRef} />
      <span className="two-up-chip">
        <b>{label}</b>
        <i>{formatTimecode(frame, fps)}</i>
      </span>
    </div>
  )
}

export function SlipTwoUp(props: { state: SlipPreviewState; fps: number }): JSX.Element {
  const { state, fps } = props
  return (
    <div className="preview-two-up" aria-hidden="true">
      <Pane mediaRef={state.mediaRef} frame={state.inFrame} label={t('Start')} fps={fps} />
      <Pane mediaRef={state.mediaRef} frame={state.outFrame} label={t('End')} fps={fps} />
    </div>
  )
}
