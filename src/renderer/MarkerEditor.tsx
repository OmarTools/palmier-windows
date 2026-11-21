/**
 * Marker editor popover — port of `Timeline/MarkerEditorPopover.swift` +
 * `Timeline/MarkerColorPicker.swift`.
 *
 * Layout mirrors the original: a Time / Duration row, Name, Comments, a 13-colour
 * swatch row, then "Remove Marker" and "Done". Edits are held in a local draft and
 * previewed live (`onPreview` → the ruler draws the draft marker); only **Done**
 * commits one `manage_markers` update. Click-outside or Escape discards the draft,
 * exactly as the original's `onDismiss` path does.
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { TimelineMarker } from '@shared/model'
import { formatTimecode, parseTimecode } from './timecode'
import { t } from './i18n'

/** `AppTheme.TimelineMarker.presetColors`. */
export const MARKER_PRESET_COLORS = [
  '#4094FF', '#40CCE6', '#40BF5C', '#F2C72E', '#FF8C26', '#E64040', '#F259A6',
  '#A666F2', '#8CBFFF', '#73E6B8', '#A6D936', '#C79E6B', '#D1D1D1'
]

/** `TextStyle.RGBA.hexString` — always uppercase `#RRGGBBAA`. */
export function rgbaToHex(c: { r: number; g: number; b: number; a: number }): string {
  const byte = (v: number): string =>
    Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0').toUpperCase()
  return `#${byte(c.r)}${byte(c.g)}${byte(c.b)}${byte(c.a)}`
}

function hexToRgba(hex: string): { r: number; g: number; b: number; a: number } | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(hex.trim())
  if (!m) return null
  const digits = m[1].length === 3 ? m[1].split('').map((d) => d + d).join('') : m[1]
  const num = parseInt(digits.slice(0, 6), 16)
  const alpha = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1
  return {
    r: ((num >> 16) & 255) / 255,
    g: ((num >> 8) & 255) / 255,
    b: (num & 255) / 255,
    a: alpha
  }
}

interface Props {
  marker: TimelineMarker
  fps: number
  onPreview: (draft: TimelineMarker) => void
  onApply: (draft: TimelineMarker) => void
  onRemove: () => void
  onDismiss: () => void
}

/** Frames field: timecode text, committed on Enter/blur, scrubbed by horizontal drag. */
function TimeField({
  label, value, fps, onChange
}: { label: string; value: number; fps: number; onChange: (frames: number) => void }): JSX.Element {
  const [text, setText] = useState(() => formatTimecode(value, fps))
  const [editing, setEditing] = useState(false)
  useEffect(() => {
    if (!editing) setText(formatTimecode(value, fps))
  }, [value, fps, editing])

  const commit = (raw: string): void => {
    const parsed = parseTimecode(raw, fps)
    if (parsed === null) {
      setText(formatTimecode(value, fps))
      return
    }
    onChange(Math.max(0, parsed))
  }

  return (
    <label className="me-field">
      <span>{label}</span>
      <input
        className="field-text"
        value={text}
        onFocus={() => setEditing(true)}
        onChange={(e) => {
          setText(e.target.value)
          const parsed = parseTimecode(e.target.value, fps)
          if (parsed !== null) onChange(Math.max(0, parsed))
        }}
        onBlur={(e) => {
          setEditing(false)
          commit(e.target.value)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            commit((e.target as HTMLInputElement).value)
            ;(e.target as HTMLInputElement).blur()
          }
        }}
      />
    </label>
  )
}

export function MarkerEditor(props: Props): JSX.Element {
  const { marker, fps, onPreview, onApply, onRemove, onDismiss } = props
  const [draft, setDraft] = useState<TimelineMarker>(marker)
  const rootRef = useRef<HTMLDivElement>(null)
  const commentRef = useRef<HTMLTextAreaElement>(null)

  // Re-seed if the caller swaps the marker under us.
  useEffect(() => setDraft(marker), [marker])

  useEffect(() => {
    commentRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onDismiss()
      }
    }
    // Capture so Escape wins over the timeline's own shortcuts.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onDismiss])

  const patch = (part: Partial<TimelineMarker>): void => {
    const next = { ...draft, ...part }
    setDraft(next)
    onPreview(next)
  }

  const dismissViaOutside = (e: ReactMouseEvent): void => {
    if (e.target === e.currentTarget) onDismiss()
  }

  return (
    <div className="marker-editor-backdrop" onMouseDown={dismissViaOutside}>
      <div className="marker-editor" ref={rootRef} onMouseDown={(e) => e.stopPropagation()}>
        <div className="me-grid">
          <div className="me-row">
            <TimeField label={t('Time')} value={draft.startFrame} fps={fps} onChange={(startFrame) => patch({ startFrame })} />
            <TimeField label={t('Duration')} value={draft.durationFrames} fps={fps} onChange={(durationFrames) => patch({ durationFrames })} />
          </div>
          <div className="me-row">
            <span className="me-label">{t('Name')}</span>
            <input
              className="field-text"
              value={draft.name}
              maxLength={120}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </div>
          <div className="me-row me-row-top">
            <span className="me-label">{t('Comments')}</span>
            <textarea
              ref={commentRef}
              className="field-text me-comments"
              value={draft.comment}
              placeholder={t('Add a comment')}
              onChange={(e) => patch({ comment: e.target.value })}
            />
          </div>
          <div className="me-row">
            <span className="me-label">{t('Color')}</span>
            <span className="me-colors">
              {MARKER_PRESET_COLORS.map((hex) => {
                const rgba = hexToRgba(hex)
                const active = rgbaToHex(draft.color) === rgbaToHex(rgba!)
                return (
                  <button
                    key={hex}
                    type="button"
                    className={`me-color ${active ? 'active' : ''}`}
                    style={{ background: hex }}
                    title={hex}
                    aria-label={hex}
                    aria-pressed={active}
                    onClick={() => patch({ color: rgba! })}
                  />
                )
              })}
            </span>
          </div>
        </div>
        <div className="me-actions">
          <button type="button" className="btn danger" onClick={onRemove}>{t('Remove Marker')}</button>
          <span className="spacer" />
          <button type="button" className="btn primary" onClick={() => onApply(draft)}>{t('Done')}</button>
        </div>
      </div>
    </div>
  )
}
