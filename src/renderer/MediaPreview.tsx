/**
 * The stage half of a media preview tab — `PreviewContainerView.imagePreview` and the
 * source branch of `VideoEngine.activateTab` in one component.
 *
 * The frame is fitted to the stage by the same rule as the original's `fitSize`
 * (short-edge fit), then scaled by the shared canvas zoom. `targetRef` marks that
 * fitted rect so `CanvasGuides` can overlay guides on the media itself rather than on
 * the letterboxed stage. Video and audio elements are handed back through
 * `mediaElRef`; the transport clock in `Preview` drives them.
 */
import { useEffect, useState } from 'react'
import type { MediaManifestEntry } from '@shared/model'
import { media } from './media'
import { t as tx } from './i18n'

export interface MediaElementRef {
  current: HTMLMediaElement | null
}

function useParentSize(ref: { current: HTMLElement | null }): { w: number; h: number } {
  const [size, setSize] = useState({ w: 1, h: 1 })
  useEffect(() => {
    const el = ref.current
    const stage = el?.parentElement
    if (!el || !stage) return
    const measure = (): void => setSize({ w: stage.clientWidth, h: stage.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(stage)
    return () => ro.disconnect()
  }, [ref])
  return size
}

/** `PreviewContainerView.fitSize(in:aspect:)`. */
function fitSize(stage: { w: number; h: number }, aspect: number): { w: number; h: number } {
  if (stage.w <= 0 || stage.h <= 0 || !(aspect > 0)) return { w: 1, h: 1 }
  const widthFromHeight = stage.h * aspect
  if (widthFromHeight <= stage.w) return { w: widthFromHeight, h: stage.h }
  return { w: stage.w, h: stage.w / aspect }
}

export function MediaPreview({
  entry,
  frame,
  fps,
  zoom,
  fallbackAspect,
  targetRef,
  mediaElRef
}: {
  entry: MediaManifestEntry
  frame: number
  fps: number
  zoom: number
  /** Timeline aspect — the original's canvas shape for no-picture assets (audio). */
  fallbackAspect: number
  targetRef: { current: HTMLDivElement | null }
  mediaElRef: MediaElementRef
}): JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const [urlFailed, setUrlFailed] = useState(false)
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const stage = useParentSize(targetRef)
  const kind = entry.type as string

  useEffect(() => {
    let alive = true
    setUrl(null)
    setUrlFailed(false)
    setNatural(null)
    void media.url(entry.id).then((u) => {
      if (!alive) return
      if (u) setUrl(u)
      else setUrlFailed(true)
    })
    return () => {
      alive = false
    }
  }, [entry.id])

  // A fresh source should seek to the tab's first frame once its metadata lands; the
  // transport's paused-seek effect in `Preview` owns every later seek.
  useEffect(() => {
    const el = mediaElRef.current
    if (!el || !url) return
    const seconds = frame / Math.max(1, fps)
    const once = (): void => {
      el.currentTime = Math.min(seconds, Math.max(0, Number.isFinite(el.duration) ? el.duration : seconds))
    }
    if (el.readyState >= 1) once()
    else el.addEventListener('loadedmetadata', once, { once: true })
    return () => el.removeEventListener('loadedmetadata', once)
    // `frame` is deliberately read once per source: changing it while paused is the
    // transport's job, and changing it while playing is the media element's own clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, entry.id])

  const sourceAspect =
    (entry.sourceWidth && entry.sourceHeight && entry.sourceWidth / entry.sourceHeight) || null
  const aspect =
    (natural && natural.w > 0 && natural.h > 0 && natural.w / natural.h) ||
    sourceAspect ||
    (kind === 'image' || kind === 'video' ? 16 / 9 : fallbackAspect)
  const fit = fitSize(stage, aspect)
  const width = Math.max(1, fit.w * zoom)
  const height = Math.max(1, fit.h * zoom)

  const unavailable = (message: string): JSX.Element => (
    <div className="preview-media-unavailable">
      <span className="preview-subtitle-glyph" aria-hidden="true">
        🖼
      </span>
      <span>{message}</span>
    </div>
  )

  if (urlFailed) return unavailable(tx("Palmier couldn't load this source file."))
  if (!url) {
    return (
      <div className="preview-media-frame" ref={targetRef} style={{ width, height }}>
        <div className="preview-media-loading">{tx('Loading…')}</div>
      </div>
    )
  }

  if (kind === 'image') {
    return (
      <div className="preview-media-frame" ref={targetRef} style={{ width, height }}>
        <img
          className="preview-media-img"
          src={url}
          alt={entry.name}
          draggable={false}
          onLoad={(e) => {
            const el = e.currentTarget
            setNatural({ w: el.naturalWidth, h: el.naturalHeight })
          }}
          onError={() => setUrlFailed(true)}
        />
      </div>
    )
  }

  if (kind === 'video') {
    return (
      <div className="preview-media-frame" ref={targetRef} style={{ width, height }}>
        <video
          className="preview-media-video"
          src={url}
          playsInline
          preload="auto"
          ref={(el) => {
            mediaElRef.current = el
          }}
          onLoadedMetadata={(e) => {
            const el = e.currentTarget
            setNatural({ w: el.videoWidth, h: el.videoHeight })
            el.currentTime = Math.min(frame / Math.max(1, fps), Math.max(0, el.duration || 0))
          }}
          onError={() => setUrlFailed(true)}
        />
      </div>
    )
  }

  if (kind === 'audio') {
    return (
      <div className="preview-media-frame preview-media-frame-audio" ref={targetRef} style={{ width, height }}>
        <audio
          src={url}
          preload="auto"
          ref={(el) => {
            mediaElRef.current = el
          }}
          onLoadedMetadata={(e) => {
            const el = e.currentTarget
            el.currentTime = Math.min(frame / Math.max(1, fps), Math.max(0, el.duration || 0))
          }}
          onError={() => setUrlFailed(true)}
        />
        <span className="preview-media-audio-glyph" aria-hidden="true">
          ♪
        </span>
        <span className="preview-media-audio-name">{entry.name}</span>
      </div>
    )
  }

  return unavailable(tx('This asset has no visual preview.'))
}
