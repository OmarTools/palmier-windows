/**
 * Subtitle preview tab — the port of `SubtitlePreviewView.swift`.
 *
 * A single-file preview tab shows the parsed cue list (index, `start --> end`,
 * text) instead of the canvas; the parse itself stays in the main process
 * (`media:cues`, the same `parseSubtitles` the captions tools use), so the
 * renderer never grows a second subtitle dialect.
 */
import { useEffect, useState } from 'react'
import type { MediaCue } from '@shared/api'
import { t as tx } from './i18n'

/** `timestamp(_:)` — `HH:MM:SS,mmm` with millisecond rounding. */
const timestamp = (seconds: number): string => {
  const millis = Math.round(seconds * 1000)
  const two = (n: number): string => (n < 10 ? `0${n}` : String(n))
  return `${two(Math.floor(millis / 3_600_000))}:${two(Math.floor(millis / 60_000) % 60)}:${two(
    Math.floor(millis / 1000) % 60
  )},${String(millis % 1000).padStart(3, '0')}`
}

export function SubtitlePreview({ mediaRef }: { mediaRef: string }): JSX.Element {
  const [cues, setCues] = useState<MediaCue[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setCues([])
    setError(null)
    void window.palmier
      .mediaCues(mediaRef)
      .then((rows) => {
        if (!alive) return
        if (!rows) {
          setError(tx('Subtitle file is unavailable.'))
          return
        }
        setCues(rows)
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      alive = false
    }
  }, [mediaRef])

  if (error) {
    return (
      <div className="preview-subtitle-empty">
        <span className="preview-subtitle-glyph" aria-hidden="true">
          💬
        </span>
        <span>{error}</span>
      </div>
    )
  }

  return (
    <div className="preview-subtitle">
      {cues.map((cue, i) => (
        <div className="preview-cue" key={`${cue.index}-${i}`}>
          <div className="preview-cue-time">
            <span className="preview-cue-index">{i + 1}</span>
            <span>
              {timestamp(cue.startSeconds)} --&gt; {timestamp(cue.endSeconds)}
            </span>
          </div>
          <div className="preview-cue-text">{cue.text}</div>
        </div>
      ))}
      {cues.length === 0 && (
        <div className="preview-subtitle-empty">
          <span className="preview-subtitle-glyph" aria-hidden="true">
            💬
          </span>
          <span>{tx('This subtitle file has no cues.')}</span>
        </div>
      )}
    </div>
  )
}
