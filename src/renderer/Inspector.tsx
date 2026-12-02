/**
 * Inspector — property editor for the current selection.
 *
 * Reads come from `get_timeline` (the same projection agents see, so the panel and
 * the MCP stay in lockstep); writes go through `set_clip_properties`, `apply_color`,
 * `apply_effect`, `update_text` and `denoise_audio`.
 *
 * Sliders hold a local draft and commit once on release — one edit, one undo step.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { EFFECT_DESCRIPTORS, type EffectDescriptor } from '@shared/effects'
import { defaultTextStyle, type AnimPair, type Clip, type Crop, type RGBA, type TextAnimationPreset, type TextStyle, type Timeline } from '@shared/model'
import { useStore, useDoc, useTimeline, useManifest } from './store'
import { t as tx } from './i18n'
import { transformAt } from './compositor'
import { isCropEligible } from './PreviewOverlay'
import { denoise, denoiseAmountOf } from './denoiseAudio'
import { KeyframeStrip } from './KeyframeStrip'
import { CurveEditor, WheelPad, hueCurvePoints, type HueCurveKey, type HueTargetRow, type Pt } from './AdjustEditors'
import {
  ColorField,
  DEFAULT_HIGHLIGHT,
  NumField,
  Row as StyleRow,
  TextStyleControls,
  perWordPreset,
  rgbaHex
} from './TextStyles'
import {
  containsFrame,
  hasActiveKeyframes,
  hasKeyframeAt,
  keyframeFrames,
  removeRow,
  toolProperty,
  upsertRow,
  valueAt,
  type AnimatableProperty,
  type PropertyValue
} from './keyframes'

type Row = Record<string, unknown>

/** `InspectorView.ClipTab` - AI Edit is not ported (no account backend), so no `ai`. */
type ClipTab = 'content' | 'animate' | 'video' | 'adjust' | 'audio' | 'multicam'

const TAB_LABEL: Record<ClipTab, string> = {
  content: 'Content',
  animate: 'Animate',
  video: 'Video',
  adjust: 'Adjust',
  audio: 'Audio',
  multicam: 'Multicam'
}

interface TimelineView {
  clips: Row[]
  captions: Row[]
}

function useTimelineView(selection: string[]): TimelineView {
  const snapshot = useStore((s) => s.snapshot)
  const run = useStore((s) => s.run)
  const [view, setView] = useState<TimelineView>({ clips: [], captions: [] })

  useEffect(() => {
    if (!selection.length) {
      setView({ clips: [], captions: [] })
      return
    }
    let alive = true
    void run('get_timeline', { captionDetail: true }).then((res) => {
      if (!alive || !res) return
      try {
        const parsed = JSON.parse(res.text) as { tracks?: { clips?: Row[] }[]; captionGroups?: { clips?: Row[] }[] }
        const clips: Row[] = []
        for (const track of parsed.tracks ?? []) for (const clip of track.clips ?? []) clips.push(clip)
        const captions: Row[] = []
        for (const group of parsed.captionGroups ?? []) for (const clip of group.clips ?? []) captions.push(clip)
        const wanted = new Set(selection)
        setView({
          clips: clips.filter((c) => wanted.has(String(c.clipId))),
          captions: captions.filter((c) => wanted.has(String(c.clipId)))
        })
      } catch {
        setView({ clips: [], captions: [] })
      }
    })
    return () => {
      alive = false
    }
  }, [selection, snapshot, run])

  return view
}

/**
 * `TextStyleEditingActions.commit`'s door for the Inspector — diff two styles into the
 * `update_text` style-patch vocabulary (`STYLE_KEYS`), so one row edit is exactly one
 * tool call carrying only the touched keys: in a batch every other clip keeps its own
 * values for the untouched fields, the way the original mutates each clip's style per
 * commit. Returns null when nothing changed (the call is skipped).
 */
function stylePatchOf(before: TextStyle, after: TextStyle): Row | null {
  const p: Row = {}
  if (after.fontName !== before.fontName) p.fontName = after.fontName
  if (after.fontSize !== before.fontSize) p.fontSize = after.fontSize
  if (after.widthScale !== before.widthScale) p.widthScale = after.widthScale
  if (after.heightScale !== before.heightScale) p.heightScale = after.heightScale
  if (after.isBold !== before.isBold) p.bold = after.isBold
  if (after.isItalic !== before.isItalic) p.italic = after.isItalic
  if (after.isUnderlined !== before.isUnderlined) p.underline = after.isUnderlined
  if (after.isStruckThrough !== before.isStruckThrough) p.strikethrough = after.isStruckThrough
  if (after.isOverlined !== before.isOverlined) p.overline = after.isOverlined
  if (after.tracking !== before.tracking) p.tracking = after.tracking
  if (after.lineSpacing !== before.lineSpacing) p.lineSpacing = after.lineSpacing
  if (after.fontCase !== before.fontCase) p.fontCase = after.fontCase
  if (after.alignment !== before.alignment) p.alignment = after.alignment
  if (after.blur !== before.blur) p.blur = after.blur

  const rgbaEq = (a: RGBA, b: RGBA): boolean => a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a
  if (!rgbaEq(after.color, before.color)) p.color = rgbaHex(after.color)

  const outline: Row = {}
  if (after.border.enabled !== before.border.enabled) outline.enabled = after.border.enabled
  if (!rgbaEq(after.border.color, before.border.color)) outline.color = rgbaHex(after.border.color)
  if (after.border.width !== before.border.width) outline.width = after.border.width
  if (Object.keys(outline).length) p.outline = outline

  const shadow: Row = {}
  if (after.shadow.enabled !== before.shadow.enabled) shadow.enabled = after.shadow.enabled
  if (!rgbaEq(after.shadow.color, before.shadow.color)) shadow.color = rgbaHex(after.shadow.color)
  if (after.shadow.offsetX !== before.shadow.offsetX || after.shadow.offsetY !== before.shadow.offsetY) {
    // The patch's `offset` pair takes either axis alone — send only what moved.
    const offset: Row = {}
    if (after.shadow.offsetX !== before.shadow.offsetX) offset.x = after.shadow.offsetX
    if (after.shadow.offsetY !== before.shadow.offsetY) offset.y = after.shadow.offsetY
    shadow.offset = offset
  }
  if (after.shadow.blur !== before.shadow.blur) shadow.blur = after.shadow.blur
  if (Object.keys(shadow).length) p.shadow = shadow

  const background: Row = {}
  if (after.background.enabled !== before.background.enabled) background.enabled = after.background.enabled
  if (!rgbaEq(after.background.color, before.background.color)) background.color = rgbaHex(after.background.color)
  if (after.background.paddingX !== before.background.paddingX || after.background.paddingY !== before.background.paddingY) {
    const padding: Row = {}
    if (after.background.paddingX !== before.background.paddingX) padding.x = after.background.paddingX
    if (after.background.paddingY !== before.background.paddingY) padding.y = after.background.paddingY
    background.padding = padding
  }
  if (after.background.offsetX !== before.background.offsetX || after.background.offsetY !== before.background.offsetY) {
    const center: Row = {}
    if (after.background.offsetX !== before.background.offsetX) center.x = after.background.offsetX
    if (after.background.offsetY !== before.background.offsetY) center.y = after.background.offsetY
    background.center = center
  }
  if (after.background.cornerRadius !== before.background.cornerRadius) background.cornerRadius = after.background.cornerRadius
  const bgOutline: Row = {}
  if (!rgbaEq(after.background.outlineColor, before.background.outlineColor)) bgOutline.color = rgbaHex(after.background.outlineColor)
  if (after.background.outlineWidth !== before.background.outlineWidth) bgOutline.width = after.background.outlineWidth
  if (Object.keys(bgOutline).length) background.outline = bgOutline
  if (Object.keys(background).length) p.background = background

  return Object.keys(p).length ? p : null
}

// --------------------------------------------------------------------------
// primitives
// --------------------------------------------------------------------------

function Section({ title, children, open = true }: { title: string; children: ReactNode; open?: boolean }): JSX.Element {
  const [expanded, setExpanded] = useState(open)
  return (
    <section className="insp-section">
      <button className="insp-head" onClick={() => setExpanded(!expanded)}>
        <span className={`chev ${expanded ? 'open' : ''}`}>▸</span>
        {title}
      </button>
      {expanded && <div className="insp-body">{children}</div>}
    </section>
  )
}

interface SliderProps {
  label: string
  value: number
  min: number
  max: number
  step?: number
  digits?: number
  /** The property's `KeyframeControlStrip`, shown only for keyframable fields. */
  aside?: ReactNode
  onCommit: (value: number) => void
}

function Slider({ label, value, min, max, step = 0.01, digits = 2, aside, onCommit }: SliderProps): JSX.Element {
  const [draft, setDraft] = useState(value)
  const [editing, setEditing] = useState(false)
  const pending = useRef<number | null>(null)
  useEffect(() => {
    if (!editing) setDraft(value)
  }, [value, editing])

  const commit = (): void => {
    if (pending.current !== null && pending.current !== value) onCommit(pending.current)
    pending.current = null
  }

  const numberField = (
    <input
      className="field-num"
      type="number"
      value={Number(draft.toFixed(digits))}
      min={min}
      max={max}
      step={step}
      onChange={(e) => {
        const v = Number(e.target.value)
        setDraft(v)
        pending.current = v
        setEditing(true)
      }}
      onBlur={() => {
        commit()
        setEditing(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commit()
          setEditing(false)
          ;(e.target as HTMLInputElement).blur()
        }
      }}
    />
  )

  return (
    <div className="field">
      <label>
        <span>{label}</span>
        {/* `InspectorKeyframePropertyControl` parks the rail right of the number field. */}
        {aside ? (
          <span className="field-ctl">
            {numberField}
            {aside}
          </span>
        ) : (
          numberField
        )}
      </label>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={Number(draft.toFixed(digits))}
        onChange={(e) => {
          const v = Number(e.target.value)
          setDraft(v)
          pending.current = v
          setEditing(true)
        }}
        onPointerUp={() => {
          commit()
          setEditing(false)
        }}
        onKeyUp={() => {
          commit()
          setEditing(false)
        }}
      />
    </div>
  )
}

function Toggle({ label, value, onCommit }: { label: string; value: boolean; onCommit: (v: boolean) => void }): JSX.Element {
  return (
    <label className="field inline">
      <span>{label}</span>
      <input type="checkbox" checked={value} onChange={(e) => onCommit(e.target.checked)} />
    </label>
  )
}

// --------------------------------------------------------------------------
// inspector
// --------------------------------------------------------------------------

const COLOR_KNOBS: { key: string; label: string; min: number; max: number; step: number; digits: number }[] = [
  { key: 'exposure', label: 'Exposure', min: -3, max: 3, step: 0.05, digits: 2 },
  { key: 'contrast', label: 'Contrast', min: 0.5, max: 1.5, step: 0.01, digits: 2 },
  { key: 'saturation', label: 'Saturation', min: 0, max: 2, step: 0.01, digits: 2 },
  { key: 'vibrance', label: 'Vibrance', min: -1, max: 1, step: 0.01, digits: 2 },
  { key: 'temperature', label: 'Temperature', min: 2000, max: 11000, step: 50, digits: 0 },
  { key: 'tint', label: 'Tint', min: -100, max: 100, step: 1, digits: 0 },
  { key: 'highlights', label: 'Highlights', min: -1, max: 1, step: 0.01, digits: 2 },
  { key: 'shadows', label: 'Shadows', min: -1, max: 1, step: 0.01, digits: 2 },
  { key: 'blacks', label: 'Blacks', min: -1, max: 1, step: 0.01, digits: 2 },
  { key: 'whites', label: 'Whites', min: -1, max: 1, step: 0.01, digits: 2 }
]

const COLOR_DEFAULTS: Record<string, number> = {
  exposure: 0,
  contrast: 1,
  saturation: 1,
  vibrance: 0,
  temperature: 6500,
  tint: 0,
  highlights: 0,
  shadows: 0,
  blacks: 0,
  whites: 0
}

const FX_CATEGORIES = ['Detail', 'Key', 'Blur & Sharpen', 'Stylize', 'Audio'] as const

/** `set_clip_properties.transitionOut.type` — the port's transition catalogue. */
const TRANSITION_TYPES = ['crossDissolve', 'dipToColor', 'wipeLeft', 'wipeRight'] as const

/**
 * `CropAspectLock.presets` — the aspect menu on the Inspector's Crop row. Freeform
 * releases the lock, Original resets to the untouched source; the ratios constrain the
 * crop overlay's corner drags.
 */
const CROP_PRESETS: { key: string; label: string; w?: number; h?: number }[] = [
  { key: 'free', label: 'Freeform' },
  { key: 'original', label: 'Original' },
  { key: '16x9', label: '16:9', w: 16, h: 9 },
  { key: '9x16', label: '9:16', w: 9, h: 16 },
  { key: '1x1', label: '1:1', w: 1, h: 1 },
  { key: '4x3', label: '4:3', w: 4, h: 3 },
  { key: '3x4', label: '3:4', w: 3, h: 4 },
  { key: '21x9', label: '21:9', w: 21, h: 9 }
]

const clampSpeed = (v: number): number => {
  if (!Number.isFinite(v)) return 1
  return Math.min(4, Math.max(0.25, v))
}

/** Field defaults when switching the picker to `type`. */
function transitionDefaults(type: string): Record<string, unknown> {
  return { type, ...(type === 'dipToColor' ? { color: '#000000' } : {}) }
}

/**
 * `transitionOut.color` is stored as an RGBA object, but `<input type="color">` only
 * accepts `#rrggbb` — feeding it the object makes the browser log a format error and
 * render an empty swatch.
 */
function transitionColorCss(color: unknown): string {
  if (typeof color === 'string') return /^#[0-9a-f]{6}$/i.test(color.trim()) ? color.trim() : '#000000'
  if (!color || typeof color !== 'object') return '#000000'
  const c = color as { r?: number; g?: number; b?: number }
  const byte = (v: unknown): string =>
    Math.round(Math.min(1, Math.max(0, Number(v) || 0)) * 255).toString(16).padStart(2, '0')
  return `#${byte(c.r)}${byte(c.g)}${byte(c.b)}`
}

interface TransitionRow {
  type?: string
  durationFrames?: number
  color?: string
}

/** `MulticamTab.localizedKind` — the three member kinds, as the original labels them. */
const MULTICAM_KIND_LABEL: Record<string, string> = { angle: 'Angle', mic: 'Mic', both: 'Both' }

/** `MulticamSource.Member.usable` — a member that can be an angle at all. */
const multicamUsable = (sync: { confidence: number; locked: boolean }): boolean =>
  sync.confidence > 0 || sync.locked

/** Swift's `String(format: "%+.2fs", …)` — always carries an explicit sign. */
const signedSeconds = (v: number): string => `${v < 0 ? '' : '+'}${v.toFixed(2)}s`

// --------------------------------------------------------------------------
// project settings — the inspector's no-selection state
// --------------------------------------------------------------------------

/** `AspectPreset` — label plus the canvas the original applies verbatim. */
const ASPECT_PRESETS: { label: string; width: number; height: number }[] = [
  { label: '16:9', width: 1920, height: 1080 },
  { label: '9:14', width: 1080, height: 1680 },
  { label: '9:16', width: 1080, height: 1920 },
  { label: '1:1', width: 1080, height: 1080 },
  { label: '4:3', width: 1440, height: 1080 },
  { label: '2.4:1', width: 2592, height: 1080 }
]

/** `QualityPreset` — the Resolution row matches on the short edge. */
const QUALITY_PRESETS: { label: string; shortEdge: number }[] = [
  { label: '720p', shortEdge: 720 },
  { label: '1080p', shortEdge: 1080 },
  { label: '2K', shortEdge: 1440 },
  { label: '4K', shortEdge: 2160 }
]

/** `InspectorView.fpsMenuItems`. */
const FPS_PRESETS = [24, 25, 30, 50, 60]

/** `CanvasAspectRatio.displayLabel` — reduced ratio, `x.xx:1` once past 100:1. */
function aspectLabel(width: number, height: number): string {
  if (width <= 0 || height <= 0) return '—'
  let a = width
  let b = height
  while (b !== 0) {
    const rest = a % b
    a = b
    b = rest
  }
  const reducedWidth = Math.trunc(width / a)
  const reducedHeight = Math.trunc(height / a)
  if (Math.max(reducedWidth, reducedHeight) <= 100) return `${reducedWidth}:${reducedHeight}`
  const ratio = width / height
  return ratio >= 1
    ? `${Math.round(ratio * 100) / 100}:1`
    : `1:${Math.round((1 / ratio) * 100) / 100}`
}

/** `EditorView.formatDuration` — `m:ss`, `h:mm:ss` once the project passes an hour. */
function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const mm = String(mins).padStart(2, '0')
  const ss = String(secs).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mins}:${ss}`
}

interface AspectResolution {
  width?: number
  height?: number
  message?: string
}

/**
 * `CustomAspectRatioContext.resolution` — hold the short edge, round the long edge up to
 * an even pixel, and refuse anything over 8192 (the original's `AspectRatioError`).
 */
function customResolution(horizontal: string, vertical: string, shortEdge: number): AspectResolution {
  const h = Number(horizontal.trim())
  const v = Number(vertical.trim())
  if (
    !horizontal.trim() || !vertical.trim() ||
    !Number.isFinite(h) || !Number.isFinite(v) || h <= 0 || v <= 0
  ) {
    return { message: tx('Use an aspect ratio with two positive numbers, such as 3:2.') }
  }
  if (shortEdge < 2) return { message: tx('Resolution must be at least 2 × 2 pixels.') }
  const ratio = h / v
  const short = shortEdge % 2 === 0 ? shortEdge : shortEdge + 1
  const longValue = short * Math.max(ratio, 1 / ratio)
  if (longValue > 8192) return { message: tx('Resolution must not exceed 8192 pixels on either edge.') }
  const long = Math.round(longValue / 2) * 2
  return ratio >= 1 ? { width: long, height: short } : { width: short, height: long }
}

/** `CustomAspectRatioSheet` — two ratio fields, the resolution they imply, Cancel / Apply. */
function CustomAspectSheet({
  width,
  height,
  onClose
}: {
  width: number
  height: number
  onClose: () => void
}): JSX.Element {
  const run = useStore((s) => s.run)
  const initial = aspectLabel(width, height).split(':')
  const [horizontal, setHorizontal] = useState(initial[0] ?? '')
  const [vertical, setVertical] = useState(initial[1] ?? '')
  const resolution = customResolution(horizontal, vertical, Math.min(width, height))
  const changed = horizontal !== (initial[0] ?? '') || vertical !== (initial[1] ?? '')
  const canApply = resolution.width !== undefined && resolution.height !== undefined && changed

  const apply = (): void => {
    if (!canApply || resolution.width === undefined || resolution.height === undefined) return
    void run('set_project_settings', { width: resolution.width, height: resolution.height })
    onClose()
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose()
        if (e.key === 'Enter' && canApply) apply()
      }}
    >
      <div className="modal aspect-sheet" role="dialog" aria-label={tx('Custom Aspect Ratio')}>
        <div className="modal-header">
          <h2>{tx('Custom Aspect Ratio')}</h2>
        </div>
        <div className="settings-body">
          <p className="sheet-note">{tx('Changing the ratio preserves the shorter edge.')}</p>
          <div className="aspect-fields">
            <label className="field">
              <span>{tx('Width')}</span>
              <input
                className="field-num"
                value={horizontal}
                autoFocus
                onChange={(e) => setHorizontal(e.target.value)}
              />
            </label>
            <span className="aspect-colon">:</span>
            <label className="field">
              <span>{tx('Height')}</span>
              <input
                className="field-num"
                value={vertical}
                onChange={(e) => setVertical(e.target.value)}
              />
            </label>
          </div>
          {resolution.width !== undefined && resolution.height !== undefined ? (
            <p className="sheet-res">
              {tx('Resolution')} <strong>{resolution.width} × {resolution.height}</strong>
            </p>
          ) : (
            <p className="sheet-error">{resolution.message}</p>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onClose}>{tx('Cancel')}</button>
          <button className="btn primary" disabled={!canApply} onClick={apply}>{tx('Apply')}</button>
        </div>
      </div>
    </div>
  )
}

/**
 * `CustomResolutionSheet` — type an exact width × height directly, instead of deriving
 * one from an aspect ratio at a fixed short edge. The original's Resolution menu is
 * presets only (this port's addition); the bounds are the aspect sheet's — whole
 * pixels, 2 minimum, 8192 on either edge — and odd values round up to even exactly
 * as `set_project_settings` does (`evenSize`), with the applied value shown live.
 */
function CustomResolutionSheet({
  width,
  height,
  onClose
}: {
  width: number
  height: number
  onClose: () => void
}): JSX.Element {
  const run = useStore((s) => s.run)
  const [w, setW] = useState(String(width))
  const [h, setH] = useState(String(height))
  const nw = Number(w.trim())
  const nh = Number(h.trim())
  const whole = Number.isInteger(nw) && Number.isInteger(nh)
  const inRange = whole && nw >= 2 && nh >= 2 && nw <= 8192 && nh <= 8192
  const message = !w.trim() || !h.trim() || !Number.isFinite(nw) || !Number.isFinite(nh) || !whole
    ? tx('Use two whole numbers of pixels, such as 1920 × 1080.')
    : nw < 2 || nh < 2
      ? tx('Resolution must be at least 2 × 2 pixels.')
      : tx('Resolution must not exceed 8192 pixels on either edge.')
  const even = (n: number): number => (n % 2 === 0 ? n : n + 1)
  const changed = inRange && (nw !== width || nh !== height)
  const canApply = inRange && changed

  const apply = (): void => {
    if (!canApply) return
    void run('set_project_settings', { width: nw, height: nh })
    onClose()
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose()
        if (e.key === 'Enter' && canApply) apply()
      }}
    >
      <div className="modal aspect-sheet" role="dialog" aria-label={tx('Custom Resolution')}>
        <div className="modal-header">
          <h2>{tx('Custom Resolution')}</h2>
        </div>
        <div className="settings-body">
          <p className="sheet-note">{tx('Set the canvas size in pixels; odd values round up to even.')}</p>
          <div className="aspect-fields">
            <label className="field">
              <span>{tx('Width')}</span>
              <input
                className="field-num"
                value={w}
                autoFocus
                onChange={(e) => setW(e.target.value)}
              />
            </label>
            <span className="aspect-colon">×</span>
            <label className="field">
              <span>{tx('Height')}</span>
              <input
                className="field-num"
                value={h}
                autoFocus={false}
                onChange={(e) => setH(e.target.value)}
              />
            </label>
          </div>
          {inRange ? (
            <p className="sheet-res">
              {tx('Aspect')} <strong>{aspectLabel(even(nw), even(nh))}</strong>
            </p>
          ) : (
            <p className="sheet-error">{message}</p>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onClose}>{tx('Cancel')}</button>
          <button className="btn primary" disabled={!canApply} onClick={apply}>{tx('Apply')}</button>
        </div>
      </div>
    </div>
  )
}

/**
 * `InspectorView.projectMetadataContent` — with nothing selected the Inspector edits the
 * project: a header carrying the duration, then the three Canvas menus. Each row's label
 * is the live value, so the preset that currently matches is the option that is selected
 * (the native menu's highlight takes the place of the original's checkmark).
 *
 * Deviation: the Resolution row carries a `Custom…` entry (the `CustomResolutionSheet`
 * above) — the original's Resolution menu is presets only, and typing an exact size is
 * the direct path to it (the Aspect Ratio `Custom…` sheet can only derive a size at the
 * current short edge).
 */
function ProjectSettings({ timeline }: { timeline: Timeline }): JSX.Element {
  const run = useStore((s) => s.run)
  const [customOpen, setCustomOpen] = useState(false)
  const [customResOpen, setCustomResOpen] = useState(false)

  const width = timeline.width
  const height = timeline.height
  const minEdge = Math.min(width, height)
  const quality = QUALITY_PRESETS.find((q) => q.shortEdge === minEdge)
  const aspect = ASPECT_PRESETS.find((p) => p.width === width && p.height === height)
  const currentFps = FPS_PRESETS.includes(timeline.fps) ? String(timeline.fps) : '__current'
  const totalFrames = timeline.tracks.reduce(
    (max, track) => Math.max(max, ...track.clips.map((c) => c.startFrame + c.durationFrames)),
    0
  )

  return (
    <aside className="inspector">
      <header className="insp-title">
        <strong>{tx('Project Settings')}</strong>
        <em>{formatDuration(totalFrames / Math.max(1, timeline.fps))}</em>
      </header>

      <Section title={tx('Canvas')}>
        <div className="field">
          <label>
            <span>{tx('Resolution')}</span>
            <select
              value={quality ? quality.label : '__current'}
              onChange={(e) => {
                if (e.target.value === '__custom-res') {
                  setCustomResOpen(true)
                  return
                }
                const preset = QUALITY_PRESETS.find((q) => q.label === e.target.value)
                if (preset) void run('set_project_settings', { quality: preset.label })
              }}
            >
              {!quality && <option value="__current" disabled>{`${width} × ${height}`}</option>}
              {QUALITY_PRESETS.map((q) => (
                <option key={q.label} value={q.label}>
                  {q.shortEdge === minEdge ? `${width} × ${height}` : q.label}
                </option>
              ))}
              <option value="__sep" disabled>──────────</option>
              <option value="__custom-res">{tx('Custom…')}</option>
            </select>
          </label>
        </div>

        <div className="field">
          <label>
            <span>{tx('Frame Rate')}</span>
            <select
              value={currentFps}
              onChange={(e) => {
                const next = Number(e.target.value)
                if (Number.isFinite(next) && next > 0) void run('set_project_settings', { fps: next })
              }}
            >
              {currentFps === '__current' && (
                <option value="__current" disabled>{`${timeline.fps} fps`}</option>
              )}
              {FPS_PRESETS.map((f) => (
                <option key={f} value={f}>{f} fps</option>
              ))}
            </select>
          </label>
        </div>

        <div className="field">
          <label>
            <span>{tx('Aspect Ratio')}</span>
            <select
              value={aspect ? aspect.label : '__current'}
              onChange={(e) => {
                if (e.target.value === '__custom') {
                  setCustomOpen(true)
                  return
                }
                const preset = ASPECT_PRESETS.find((p) => p.label === e.target.value)
                if (preset) void run('set_project_settings', { width: preset.width, height: preset.height })
              }}
            >
              {!aspect && <option value="__current" disabled>{aspectLabel(width, height)}</option>}
              {ASPECT_PRESETS.map((p) => (
                <option key={p.label} value={p.label}>{p.label}</option>
              ))}
              <option value="__sep" disabled>──────────</option>
              <option value="__custom">{tx('Custom…')}</option>
            </select>
          </label>
        </div>
      </Section>

      {customOpen && (
        <CustomAspectSheet width={width} height={height} onClose={() => setCustomOpen(false)} />
      )}
      {customResOpen && (
        <CustomResolutionSheet width={width} height={height} onClose={() => setCustomResOpen(false)} />
      )}
    </aside>
  )
}

export function Inspector(): JSX.Element {
  const selection = useStore((s) => s.selection)
  const run = useStore((s) => s.run)
  const playhead = useStore((s) => s.playhead)
  const setPlayhead = useStore((s) => s.setPlayhead)
  const notify = useStore((s) => s.notify)
  const cropEditing = useStore((s) => s.cropEditing)
  const cropAspect = useStore((s) => s.cropAspect)
  const setCropEditing = useStore((s) => s.setCropEditing)
  const setCropAspect = useStore((s) => s.setCropAspect)
  const chromaSampling = useStore((s) => s.chromaSampling)
  const setChromaSampling = useStore((s) => s.setChromaSampling)
  const setPlaying = useStore((s) => s.setPlaying)
  const timeline = useTimeline()
  const doc = useDoc()
  const manifest = useManifest()
  const { clips, captions } = useTimelineView(selection)
  const rows = clips.length ? clips : captions
  const primary = rows[0] ?? null
  const clipIds = rows.map((r) => String(r.clipId))
  const isText = primary ? String(primary.type) === 'text' || String(primary.type) === 'caption' : false
  const isAudio = primary ? String(primary.type) === 'audio' : false
  // `apply_color` needs a video or image clip — the Adjust editors (curves, wheels, hue
  // curves, LUT) only mount where the tool would actually accept the commit.

  // `InspectorView.onChange(of: editor.selectedClipIds)` -> `resolvePreferredTab()`
  // -> `cropEditingActive = false`; the same onChange also cancels chroma sampling.
  // A tab change only exits crop mode when it leaves Video (Swift's
  // `onChange(of: preferredTab)`), so the sampler can stay armed across a tab hop.
  // Ref-tracked so a remount doesn't count as a change.
  const selKey = selection.join('|')
  const selRef = useRef(selKey)
  useEffect(() => {
    if (selRef.current === selKey) return
    selRef.current = selKey
    const st = useStore.getState()
    if (st.cropEditing) st.setCropEditing(false)
    if (st.chromaSampling) st.setChromaSampling(null)
    // A single text clip opens Content; leaving that shape returns to Video. Any
    // other preferred tab survives a selection change and falls back via `activeTab`.
    const selected = timeline?.tracks.flatMap((t) => t.clips).filter((c) => selection.includes(c.id)) ?? []
    const singleText = selected.length === 1 &&
      (selected[0].mediaType === 'text' || selected[0].mediaType === 'caption')
    setPreferredTab((prev) => singleText ? 'content' : prev === 'content' ? 'video' : prev)
  }, [selKey])

  // Text panel local state: the Style group's expansion (`styleExpanded` in `TextTab`,
  // whose `EditorPanelGroup` starts expanded) and the content field's draft.
  // `TextContentField` applies every keystroke and commits at end-of-edit; this port has
  // no live-apply pass, so it drafts locally and commits once on blur — a run per
  // keystroke would be an undo step per keystroke.
  const [styleOpen, setStyleOpen] = useState(true)
  const [contentDraft, setContentDraft] = useState<string | null>(null)
  useEffect(() => setContentDraft(null), [primary?.clipId])

  // `@State private var preferredTab: ClipTab = .video`
  const [preferredTab, setPreferredTab] = useState<ClipTab>('video')

  // The denoise bake memo lives outside the store (main runs the ffmpeg bake through
  // `media:denoiseBake`), so the Denoise row subscribes to it directly — the port of
  // `EditorViewModel.denoiseBaked/denoiseInFlight/denoiseFailed`, which are view-model
  // state in the original too.
  useSyncExternalStore(denoise.subscribe, () => denoise.version)

  // The multicam group lives on the raw document (the `get_timeline` projection doesn't
  // carry it), so read it from the snapshot the store already holds.
  const rawClip = timeline?.tracks.flatMap((t) => t.clips).find((c) => selection.includes(c.id)) ?? null
  const multicamGroup = rawClip?.multicamGroupId
    ? (doc?.multicamGroups ?? []).find((g) => g.id === rawClip.multicamGroupId) ?? null
    : null

  // `InspectorView.availableTabs(for:...)` - Content/Animate only for a text-only
  // selection, Video/Adjust for non-text visuals, Audio when audio is selected, and
  // Multicam when the lead clip belongs to a group. AI Edit has no backend here.
  const rowType = (row: Row): string => String(row.type)
  const isTextRow = (row: Row): boolean => rowType(row) === 'text' || rowType(row) === 'caption'
  const textOnly = rows.length > 0 && rows.every(isTextRow)
  const visualRowIds = rows
    .filter((row) => !isTextRow(row) && rowType(row) !== 'audio')
    .map((row) => String(row.clipId))
  const audioRowIds = rows.filter((row) => rowType(row) === 'audio').map((row) => String(row.clipId))
  const tabs: ClipTab[] = []
  if (textOnly) tabs.push('content', 'animate')
  if (visualRowIds.length) tabs.push('video', 'adjust')
  if (audioRowIds.length) tabs.push('audio')
  if (multicamGroup) tabs.push('multicam')
  // `activeTab(in:)` - the preferred tab when available, else the first one.
  const activeTab: ClipTab = tabs.includes(preferredTab) ? preferredTab : (tabs[0] ?? 'video')
  // Visual tools must never receive an audio id in a mixed selection.
  const propsClipIds =
    activeTab === 'video' || activeTab === 'adjust' ? visualRowIds
      : activeTab === 'audio' ? audioRowIds
        : clipIds

  const changeTab = (tab: ClipTab): void => {
    setPreferredTab(tab)
    if (tab !== 'video') setCropEditing(false)
  }

  const num = (row: Row | null, key: string, fallback: number): number => {
    const v = row?.[key]
    return typeof v === 'number' ? v : fallback
  }

  if (!selection.length || !primary) {
    // The original shows `projectMetadataContent` here — with nothing selected the
    // Inspector edits the project instead of a clip.
    return timeline ? (
      <ProjectSettings timeline={timeline} />
    ) : (
      <aside className="inspector">
        <div className="insp-empty">
          <strong>{tx('Nothing selected')}</strong>
          <span>{tx('Select a clip in the timeline to edit it here. Every change is an undoable tool call — an MCP agent can make the same edit.')}</span>
        </div>
      </aside>
    )
  }

  const color = (primary.color ?? {}) as Record<string, number>
  const transform = (primary.transform ?? { centerX: 0.5, centerY: 0.5, width: 1, height: 1, rotation: 0 }) as Record<string, number>
  const effects = (primary.effects ?? []) as { type: string; params: Record<string, number>; enabled?: boolean }[]
  // `invertApplied(to:)` — on only when every selected clip carries an enabled stylize.invert.
  const invertOn =
    rows.length > 0 &&
    rows.every((r) =>
      ((r.effects ?? []) as { type: string; enabled?: boolean }[]).some(
        (e) => e.type === 'stylize.invert' && e.enabled !== false
      )
    )
  const transition = (primary.transitionOut ?? null) as TransitionRow | null
  const transitionType = transition?.type && (TRANSITION_TYPES as readonly string[]).includes(transition.type)
    ? transition.type
    : 'none'
  const transitionDuration = Math.max(1, Math.round(transition?.durationFrames ?? 15))
  const transitionColor = transitionColorCss(transition?.color)

  // `AudioTab.denoiseRow(audios:)` — the selected AUDIO clips' denoise state:
  // `allOn` (every clip denoising), the shared Strength, a running bake, and the
  // failure hint the original shows under the row.
  const denoiseClips =
    timeline?.tracks.flatMap((t) => t.clips).filter((c) => clipIds.includes(c.id) && c.mediaType === 'audio') ?? []
  // The tool takes AUDIO ids only (`ToolExecutor+Denoise` maps `Set(audios.map(\.id))`)
  // — a mixed selection must not hand it the video clips.
  const denoiseClipIds = denoiseClips.map((c) => String(c.id))
  const denoiseOn = denoiseClips.length > 0 && denoiseClips.every((c) => denoiseAmountOf(c) > 0)
  const denoiseStrength = denoiseClips.length > 0 ? denoiseAmountOf(denoiseClips[0]) : 0.6
  const denoiseBaking = denoiseClips.some((c) => denoise.isBaking(c.mediaRef))
  const denoiseFailed = denoiseOn && !denoiseBaking && denoiseClips.some((c) => denoise.didFail(c.mediaRef))

  // `TextTab` reads — the raw document clip (the `styleProjection` delta omits defaults
  // and renames keys, so it can't feed TextStyleControls), the fill gate, and the tab's
  // styleDefaults (footage fill keeps the black matte as its default color).
  const textClip = timeline?.tracks.flatMap((t) => t.clips).find((c) => c.id === String(primary.clipId)) ?? null
  const textStyle: TextStyle = textClip?.textStyle ?? defaultTextStyle()
  const isBatch = clipIds.length > 1
  const fillMode = String(primary.fillMode ?? 'color')
  const textStyleDefaults: TextStyle =
    fillMode === 'footage' ? { ...defaultTextStyle(), color: { r: 0, g: 0, b: 0, a: 1 } } : defaultTextStyle()
  const textAnim = String(primary.animation ?? 'none') as TextAnimationPreset
  const textHighlight = textClip?.textAnimation?.highlight ?? DEFAULT_HIGHLIGHT
  // `TextAnimateTab.targetIds` — animation edits expand to the whole caption group.
  const animTargets = (): Row => {
    const groupId = String(primary.captionGroupId ?? '')
    return groupId ? { clipIds, captionGroupId: groupId } : { clipIds }
  }

  const props = (patch: Record<string, unknown>): Promise<unknown> =>
    run('set_clip_properties', { clipIds: propsClipIds, ...patch })

  // The keyframable fields read the playhead's *live* values: `transformAt` / `valueAt`
  // are the very samplers the preview composites with, so scrubbing a keyframed clip
  // animates its fields the way `KeyframePropertyValueFields` does. With no raw clip in
  // hand (selection pointing outside this timeline) they fall back to the static row.
  const liveTransform = rawClip ? transformAt(rawClip, playhead) : null
  const liveCrop = rawClip ? (valueAt(rawClip, 'crop', playhead) as Crop) : null
  const liveOpacity = rawClip ? Number(valueAt(rawClip, 'opacity', playhead)) : null
  const liveVolumeDb = rawClip ? Number(valueAt(rawClip, 'volume', playhead)) : null

  /**
   * `EditorViewModel.setAnimationValue` — one edit, two homes. A live keyframe track
   * takes the value as a keyframe under the playhead (`writeOpacity`, `writePosition`,
   * …); anything else takes the static field, which tool-side clears that property's
   * track exactly as `set_clip_properties` documents.
   *
   * Swift returns without writing when the track is live but the playhead has left the
   * clip; here that case says so in the toast instead of letting the slider snap back
   * without a word.
   */
  const animWrite = (
    property: AnimatableProperty,
    writeStatic: () => Promise<unknown>,
    next: (clip: Clip) => PropertyValue
  ): void => {
    if (rawClip && rows.length === 1 && hasActiveKeyframes(rawClip, property)) {
      if (!containsFrame(rawClip, playhead)) {
        notify(tx('Move playhead inside the clip'))
        return
      }
      void run('set_keyframes', {
        clipId: rawClip.id,
        property: toolProperty(property),
        keyframes: upsertRow(rawClip, property, playhead, next(rawClip))
      })
      return
    }
    void writeStatic()
  }

  /**
   * `InspectorKeyframePropertyControl` / `InspectorKeyframeControls` — the rail beside a
   * property's fields: step through this clip's own keyframes, stamp or drop the one
   * under the playhead. With a multi-selection Swift swaps the whole thing for a clear
   * spacer, so here every action goes null and the help text says why.
   */
  const rail = (property: AnimatableProperty): JSX.Element => {
    const clip = rows.length === 1 ? rawClip : null
    const frames = clip ? keyframeFrames(clip, property) : []
    const on = clip ? hasKeyframeAt(clip, property, playhead) : false
    const live = !!clip && containsFrame(clip, playhead)
    const before = frames.filter((f) => f < playhead)
    const after = frames.filter((f) => f > playhead)
    const prevFrame = before.length ? Math.max(...before) : null
    const nextFrame = after.length ? Math.min(...after) : null
    const toggle = (): void => {
      if (!clip || !containsFrame(clip, playhead)) return
      const rowsOut = on
        ? removeRow(clip, property, playhead)
        : upsertRow(clip, property, playhead, valueAt(clip, property, playhead))
      void run('set_keyframes', { clipId: clip.id, property: toolProperty(property), keyframes: rowsOut })
    }
    return (
      <KeyframeStrip
        onPrev={prevFrame !== null ? () => setPlayhead(prevFrame) : null}
        onNext={nextFrame !== null ? () => setPlayhead(nextFrame) : null}
        onToggle={live ? toggle : null}
        isOnKeyframe={on}
        hasKeyframes={clip ? hasActiveKeyframes(clip, property) : false}
        unavailableHelp={clip ? tx('Move playhead inside the clip') : tx('Select a single clip')}
      />
    )
  }

  // `selection.nonTextVisualClips` — exactly one crop-eligible clip lights the row up;
  // multi-select (or a text/audio/caption-only one) dims it with Swift's help text.
  const eligibleSelected =
    timeline?.tracks.flatMap((t) => t.clips).filter((c) => selection.includes(c.id) && isCropEligible(c)) ?? []
  const canCrop = eligibleSelected.length === 1
  const cropTarget = canCrop ? eligibleSelected[0] : null
  const cropAspectKey = cropAspect.kind === 'fixed' ? `${cropAspect.w}x${cropAspect.h}` : cropAspect.kind

  // The sampler's gate: `selection.nonTextVisualClips.count == 1` in the original —
  // narrowed here to video/image because that is `apply_effect`'s door too (the commit
  // has to be able to land; a generator/sequence sample would throw). The original
  // hides the button outright outside that shape, so this row does the same.
  const sampleEligible =
    timeline?.tracks
      .flatMap((t) => t.clips)
      .filter(
        (c) =>
          selection.includes(c.id) && (c.mediaType === 'video' || c.mediaType === 'image')
      ) ?? []
  const canSample = sampleEligible.length === 1
  const sampleTarget = canSample ? sampleEligible[0] : null

  /**
   * `EditorViewModel.toggleChromaKeySampling` — nil → pause + arm this clip (Swift
   * clears the id first, so a re-arm re-pauses), armed → cancel. The preview-side
   * disable is `applyChromaArmPatch`'s job; nothing is written to the document on
   * either path, so arming and cancelling never cost an undo step.
   */
  const toggleChromaSampling = (): void => {
    const st = useStore.getState()
    if (!canSample || !sampleTarget) return
    if (st.chromaSampling === sampleTarget.id) {
      st.setChromaSampling(null)
      return
    }
    st.setChromaSampling(null)
    st.setPlaying(false) // Swift's `pause()` on arm
    st.setChromaSampling(sampleTarget.id)
  }

  /** `EditorViewModel.sourceDimensions(for:)` — manifest dims, or the child of a sequence clip. */
  const sourceDimsFor = (clip: Clip): { w: number; h: number } | null => {
    const entry = manifest?.entries.find((e) => e.id === clip.mediaRef)
    if (entry && entry.sourceWidth && entry.sourceHeight) return { w: entry.sourceWidth, h: entry.sourceHeight }
    if (clip.sourceClipType === 'sequence') {
      const child = doc?.timelines.find((t) => t.id === clip.mediaRef)
      if (child && child.width > 0 && child.height > 0) return { w: child.width, h: child.height }
    }
    return null
  }

  /** `EditorViewModel.cropFittingAspect(for:targetPixelAspect:)` — centered anchor (0.5/0.5). */
  const cropFittingAspect = (srcW: number, srcH: number, target: number): Crop => {
    const sourceAspect = srcW / srcH
    if (Math.abs(sourceAspect - target) < 0.0001) return { left: 0, top: 0, right: 0, bottom: 0 }
    if (sourceAspect > target) {
      const total = 1 - target / sourceAspect
      const left = total * 0.5
      return { left, top: 0, right: total - left, bottom: 0 }
    }
    const total = 1 - sourceAspect / target
    const top = total * 0.5
    return { left: 0, top, right: 0, bottom: total - top }
  }

  /** `EditorViewModel.applyCropPreset(_:on:)` — lock first, refit unless already matching. */
  const applyCropPreset = (key: string): void => {
    const preset = CROP_PRESETS.find((p) => p.key === key)
    if (!preset || !canCrop || !cropTarget) return
    if (preset.key === 'free') {
      // `.free` only clears the lock.
      setCropAspect({ kind: 'free' })
      return
    }
    if (preset.key === 'original') {
      // `.original` resets to the untouched source.
      setCropAspect({ kind: 'original' })
      void run('set_clip_properties', { clipIds: [cropTarget.id], crop: { left: 0, top: 0, right: 0, bottom: 0 } })
      return
    }
    const w = preset.w ?? 0
    const h = preset.h ?? 1
    setCropAspect({ kind: 'fixed', w, h })
    const target = w / h
    const dims = sourceDimsFor(cropTarget)
    if (!dims) return // `sourceDimensions` guard in Swift: the lock stands alone, inert.
    // "Already matching → lock only": compare the current crop's pixel ratio to target.
    const live = (rawClip ? (valueAt(rawClip, 'crop', playhead) as Crop) : null) ?? { left: 0, top: 0, right: 0, bottom: 0 }
    const curAspect = ((1 - live.left - live.right) * dims.w) / ((1 - live.top - live.bottom) * dims.h)
    if (Math.abs(curAspect - target) <= 1e-4) return
    void run('set_clip_properties', { clipIds: [cropTarget.id], crop: cropFittingAspect(dims.w, dims.h, target) })
  }

  /** The row's reset arrow — `cropAspectLock = .free; crop = Crop(); cropTrack = nil`. */
  const resetCrop = (): void => {
    if (!canCrop || !cropTarget) return
    setCropAspect({ kind: 'free' })
    // All zeros restore the full source, and the tool clears crop keyframes with it —
    // one undo step, exactly as Swift's grouped `commitClipProperty` lands it.
    void run('set_clip_properties', { clipIds: [cropTarget.id], crop: { left: 0, top: 0, right: 0, bottom: 0 } })
  }

  return (
    <aside className="inspector">
      <header className="insp-title">
        <span className={`badge type-${primary.type}`}>{String(primary.type)}</span>
        <strong title={String(primary.name ?? primary.clipId)}>{String(primary.name ?? primary.content ?? primary.clipId)}</strong>
        {rows.length > 1 && <em>+{rows.length - 1} more</em>}
      </header>

      {/* `tabBar(_:selectedTab:)` - hidden when the selection only has one shape. */}
      {tabs.length > 1 && (
        <div className="insp-tabs" role="tablist" aria-label={tx('Inspector tabs')}>
          {tabs.map((tab) => (
            <button
              key={tab}
              role="tab"
              aria-selected={tab === activeTab}
              className={`insp-tab ${tab === activeTab ? 'on' : ''}`}
              onClick={() => changeTab(tab)}
            >
              {tx(TAB_LABEL[tab])}
            </button>
          ))}
        </div>
      )}

      {activeTab === 'multicam' && multicamGroup && (
        <Section title={multicamGroup.name || tx('Multicam')}>
          <ul className="mc-members">
            {multicamGroup.members.map((m) => {
              const usable = multicamUsable(m.sync)
              const isMaster = m.id === multicamGroup.masterMemberId
              return (
                <li key={m.id} className="mc-member">
                  <span className={`mc-kind mc-kind-${m.kind}`}>{tx(MULTICAM_KIND_LABEL[m.kind] ?? m.kind)}</span>
                  <span className="mc-angle" title={m.angleLabel}>{m.angleLabel}</span>
                  {isMaster && (
                    <span className="mc-star" title={tx("Master — defines the group's clock and transcript.")}>★</span>
                  )}
                  <span className="spacer" />
                  {usable ? (
                    <span
                      className="mc-sync"
                      title={`Starts ${m.sync.offsetSeconds.toFixed(2)}s into the group's clock; matched the master with ${Math.round(m.sync.confidence * 100)}% confidence.`}
                    >
                      {signedSeconds(m.sync.offsetSeconds)} · {Math.round(m.sync.confidence * 100)}%
                    </span>
                  ) : (
                    <span className="mc-warn" title={tx('Not synced — unusable as an angle.')}>⚠</span>
                  )}
                </li>
              )
            })}
          </ul>
        </Section>
      )}

      {(activeTab === 'video' || activeTab === 'audio' || activeTab === 'content') && (
        <Section title={tx('Timing')}>
        <div className="kv">
          <span>{tx('Start')}</span>
          <b>{num(primary, 'startFrame', 0)}</b>
          <span>{tx('Duration')}</span>
          <b>{num(primary, 'durationFrames', 0)} f</b>
        </div>
        <div className="field">
          <label>
            <span>{tx('Speed')}</span>
            <input
              className="field-num"
              type="number"
              value={Number(num(primary, 'speed', 1).toFixed(2))}
              min={0.25}
              max={4}
              step={0.05}
              onChange={(e) => void props({ speed: clampSpeed(Number(e.target.value)) })}
            />
          </label>
          <div className="speed-row">
            <input
              type="range"
              min={0.25}
              max={4}
              step={0.05}
              value={num(primary, 'speed', 1)}
              onChange={(e) => void props({ speed: clampSpeed(Number(e.target.value)) })}
            />
            <button className="btn" title={tx('Reset speed to 1×')} onClick={() => void props({ speed: 1 })}>1×</button>
          </div>
        </div>
        <Slider label={tx('Fade in (frames)')} value={num(primary, 'fadeInFrames', 0)} min={0} max={Math.max(120, num(primary, 'durationFrames', 1))} step={1} digits={0} onCommit={(v) => void props({ fadeInFrames: Math.round(v) })} />
        <Slider label={tx('Fade out (frames)')} value={num(primary, 'fadeOutFrames', 0)} min={0} max={Math.max(120, num(primary, 'durationFrames', 1))} step={1} digits={0} onCommit={(v) => void props({ fadeOutFrames: Math.round(v) })} />
        {isAudio && (
          <Slider
            label={tx('Volume (dB)')}
            value={
              liveVolumeDb ??
              Math.max(-60, Math.min(15, 20 * Math.log10(Math.max(1e-4, num(primary, 'volume', 1)))))
            }
            min={-60}
            max={15}
            step={0.5}
            digits={1}
            aside={rail('volume')}
            onCommit={(v) => animWrite('volume', () => props({ volumeDb: v }), () => v)}
          />
        )}
        {isAudio && (
          <>
            <StyleRow
              label={tx('Denoise')}
              help={tx('Removes background noise from this audio using an on-device model.')}
              onReset={
                denoiseOn
                  ? () => void run('denoise_audio', { clipIds: denoiseClipIds, enabled: false })
                  : undefined
              }
            >
              {denoiseOn && (
                <span title={tx('Blends denoised and original audio — lower this if voices sound thin or over-compressed.')}>
                  <NumField
                    value={denoiseStrength}
                    min={0}
                    max={1}
                    digits={0}
                    displayMultiplier={100}
                    suffix="%"
                    onCommit={(v) => void run('denoise_audio', { clipIds: denoiseClipIds, enabled: true, strength: v })}
                  />
                </span>
              )}
              <input
                type="checkbox"
                checked={denoiseOn}
                title={tx('Denoise')}
                onChange={(e) => void run('denoise_audio', { clipIds: denoiseClipIds, enabled: e.target.checked })}
              />
            </StyleRow>
            {denoiseBaking && <div className="dn-status">{tx('Removing background noise…')}</div>}
            {denoiseFailed && (
              <div className="dn-status dn-error">
                {tx('Denoise failed. Playback uses the original audio — adjust Strength to retry.')}
              </div>
            )}
          </>
        )}
        </Section>
      )}

      {activeTab === 'video' && (
        <Section title={tx('Transition')}>
          <div className="field">
            <label>
              <span>{tx('Type')}</span>
              <select
                value={transitionType}
                onChange={(e) => {
                  const type = e.target.value
                  if (type === 'none') void props({ transitionOut: null })
                  else void props({ transitionOut: { ...transitionDefaults(type), durationFrames: transitionDuration } })
                }}
              >
                <option value="none">{tx('None')}</option>
                {TRANSITION_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
          </div>
          {transitionType !== 'none' && (
            <>
              <Slider
                label={tx('Duration (frames)')}
                value={transitionDuration}
                min={1}
                max={Math.max(1, Math.min(120, Math.round(num(primary, 'durationFrames', 30) / 2)))}
                step={1}
                digits={0}
                onCommit={(v) => void props({ transitionOut: { ...transitionDefaults(transitionType), durationFrames: Math.max(1, Math.round(v)) } })}
              />
              {transitionType === 'dipToColor' && (
                <label className="field inline">
                  <span>{tx('Dip colour')}</span>
                  <input
                    type="color"
                    value={transitionColor}
                    onChange={(e) => void props({ transitionOut: { ...transitionDefaults('dipToColor'), durationFrames: transitionDuration, color: e.target.value } })}
                  />
                </label>
              )}
              <p className="tl-hint">{tx('Renders over the cut into the next clip on this track.')}</p>
            </>
          )}
        </Section>
      )}

      {activeTab === 'video' && (
        <Section title={tx('Transform')}>
          <div className="grid2">
            <Slider
              label="X"
              value={liveTransform ? liveTransform.centerX : (num(transform, 'centerX', 0.5) as number)}
              min={-1}
              max={2}
              step={0.005}
              digits={3}
              aside={rail('position')}
              onCommit={(v) =>
                animWrite('position', () => props({ transform: { centerX: v } }), (c) => {
                  // `writePosition(setX:)` — the pair keeps Y, X lands as topLeft.
                  const size = valueAt(c, 'scale', playhead) as AnimPair
                  const pos = valueAt(c, 'position', playhead) as AnimPair
                  return { a: v - size.a / 2, b: pos.b }
                })
              }
            />
            <Slider
              label="Y"
              value={liveTransform ? liveTransform.centerY : (num(transform, 'centerY', 0.5) as number)}
              min={-1}
              max={2}
              step={0.005}
              digits={3}
              onCommit={(v) =>
                animWrite('position', () => props({ transform: { centerY: v } }), (c) => {
                  const size = valueAt(c, 'scale', playhead) as AnimPair
                  const pos = valueAt(c, 'position', playhead) as AnimPair
                  return { a: pos.a, b: v - size.b / 2 }
                })
              }
            />
            <Slider
              label={tx('Width')}
              value={liveTransform ? liveTransform.width : (num(transform, 'width', 1) as number)}
              min={0.05}
              max={3}
              step={0.005}
              digits={3}
              aside={rail('scale')}
              onCommit={(v) =>
                animWrite('scale', () => props({ transform: { width: v } }), (c) => {
                  const size = valueAt(c, 'scale', playhead) as AnimPair
                  return { a: v, b: size.b }
                })
              }
            />
            <Slider
              label={tx('Height')}
              value={liveTransform ? liveTransform.height : (num(transform, 'height', 1) as number)}
              min={0.05}
              max={3}
              step={0.005}
              digits={3}
              onCommit={(v) =>
                animWrite('scale', () => props({ transform: { height: v } }), (c) => {
                  const size = valueAt(c, 'scale', playhead) as AnimPair
                  return { a: size.a, b: v }
                })
              }
            />
            <Slider
              label={tx('Rotation')}
              value={liveTransform ? liveTransform.rotation : (num(transform, 'rotation', 0) as number)}
              min={-180}
              max={180}
              step={1}
              digits={0}
              aside={rail('rotation')}
              onCommit={(v) => animWrite('rotation', () => props({ transform: { rotation: v } }), () => v)}
            />
          </div>
          <div className="row">
            <button className="btn" onClick={() => void props({ transform: { flipHorizontal: !primary.flipHorizontal } })} >
              {tx('Flip H')} {primary.flipHorizontal ? tx('on') : tx('off')}
            </button>
            <button className="btn" onClick={() => void props({ transform: { flipVertical: !primary.flipVertical } })}>
              {tx('Flip V')} {primary.flipVertical ? tx('on') : tx('off')}
            </button>
          </div>
        </Section>
      )}

      {activeTab === 'video' && (
        <Section title={tx('Compositing')}>
          <Slider
            label={tx('Opacity')}
            value={liveOpacity ?? (num(primary, 'opacity', 1) as number)}
            min={0}
            max={1}
            step={0.01}
            digits={2}
            aside={rail('opacity')}
            onCommit={(v) => animWrite('opacity', () => props({ opacity: v }), () => v)}
          />
          <label className="field inline">
            <span>{tx('Blend')}</span>
            <select
              value={String(primary.blendMode ?? 'normal')}
              onChange={(e) => void props({ blendMode: e.target.value })}
            >
              {['normal', 'darken', 'multiply', 'colorBurn', 'lighten', 'screen', 'colorDodge', 'overlay', 'softLight', 'hardLight', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity'].map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </label>
          <Slider label={tx('Corner rounding')} value={num(primary, 'edgeRounding', 0) as number} min={0} max={1} step={0.01} digits={2} onCommit={(v) => void props({ edgeRounding: v })} />
          <Slider label={tx('Edge softness')} value={num(primary, 'edgeSoftness', 0) as number} min={0} max={1} step={0.01} digits={2} onCommit={(v) => void props({ edgeSoftness: v })} />
          {!isAudio && (
            <>
              <div className="row">
                <button
                  className={`btn${cropEditing ? ' active' : ''}`}
                  disabled={!canCrop}
                  title={
                    !canCrop
                      ? tx('Crop applies to one clip at a time')
                      : cropEditing
                        ? tx('Stop editing crop on canvas')
                        : tx('Edit crop on canvas')
                  }
                  onClick={() => setCropEditing(!cropEditing)}
                >
                  {tx('Crop')}{cropEditing ? ' on' : ''}
                </button>
                <select
                  className="cr-aspect"
                  disabled={!canCrop}
                  title={tx('Choose a crop aspect')}
                  value={cropAspectKey}
                  onChange={(e) => applyCropPreset(e.target.value)}
                >
                  {CROP_PRESETS.map((p) => (
                    <option key={p.key} value={p.key}>
                      {tx(p.label)}
                    </option>
                  ))}
                </select>
                <button className="btn" disabled={!canCrop} title={tx('Reset: Crop')} onClick={resetCrop}>
                  &#8634;
                </button>
                <span className="spacer" />
                {rail('crop')}
              </div>
              <div className="grid2">
                <Slider
                  label={tx('Crop L')}
                  value={liveCrop ? liveCrop.left : (num(primary.crop as Row, 'left', 0) as number)}
                  min={0}
                  max={0.95}
                  step={0.01}
                  digits={2}
                  onCommit={(v) =>
                  animWrite('crop', () => props({ crop: { left: v } }), (c) => ({
                    ...(valueAt(c, 'crop', playhead) as Crop),
                    left: v
                  }))
                }
              />
              <Slider
                label={tx('Crop T')}
                value={liveCrop ? liveCrop.top : (num(primary.crop as Row, 'top', 0) as number)}
                min={0}
                max={0.95}
                step={0.01}
                digits={2}
                onCommit={(v) =>
                  animWrite('crop', () => props({ crop: { top: v } }), (c) => ({
                    ...(valueAt(c, 'crop', playhead) as Crop),
                    top: v
                  }))
                }
              />
              <Slider
                label={tx('Crop R')}
                value={liveCrop ? liveCrop.right : (num(primary.crop as Row, 'right', 0) as number)}
                min={0}
                max={0.95}
                step={0.01}
                digits={2}
                onCommit={(v) =>
                  animWrite('crop', () => props({ crop: { right: v } }), (c) => ({
                    ...(valueAt(c, 'crop', playhead) as Crop),
                    right: v
                  }))
                }
              />
              <Slider
                label={tx('Crop B')}
                value={liveCrop ? liveCrop.bottom : (num(primary.crop as Row, 'bottom', 0) as number)}
                min={0}
                max={0.95}
                step={0.01}
                digits={2}
                onCommit={(v) =>
                  animWrite('crop', () => props({ crop: { bottom: v } }), (c) => ({
                    ...(valueAt(c, 'crop', playhead) as Crop),
                    bottom: v
                  }))
                }
              />
              </div>
            </>
          )}
        </Section>
      )}

      {activeTab === 'content' && isText && (
        <>
          <Section title={tx('Text')}>
            {/* `TextContentField` — applies live and commits at end-of-edit there; here it
                drafts locally (keystrokes never revert under a `get_timeline` round-trip)
                and commits one tool call on blur. Batch selection edits one clip at a
                time in the original, so the field bows out. */}
            <textarea
              className="field-text"
              value={contentDraft ?? String(primary.content ?? '')}
              rows={3}
              disabled={isBatch}
              title={isBatch ? tx('Text content edits one clip at a time, as in the original') : undefined}
              onChange={(e) => setContentDraft(e.target.value)}
              onBlur={() => {
                const next = contentDraft
                setContentDraft(null)
                if (next !== null && next !== String(primary.content ?? '')) {
                  void run('update_text', { clipIds, content: next })
                }
              }}
            />
          </Section>

          {/* `TextStyleControls` as `TextTab` mounts it: Position / Tilt / Rotation / Fill
              ride the `afterAlignment` slot, Opacity rides `afterColor`, and the font menu
              hovers without a live-apply pass (pick commits). Every gesture diffs against
              the clip and lands as one `update_text`. */}
          <TextStyleControls
            style={textStyle}
            defaults={textStyleDefaults}
            onStyle={(mut) => {
              const patch = stylePatchOf(textStyle, mut(textStyle))
              if (patch) void run('update_text', { clipIds, style: patch })
            }}
            onStylePreview={() => {
              /* No live-apply pass: a hover preview here would be a tool call per menu
                 item, so the font menu commits on pick only. */
            }}
            styleOpen={styleOpen}
            onStyleOpen={() => setStyleOpen((o) => !o)}
            showsColorControl={fillMode !== 'inverted'}
            showsSolidFillControls={fillMode === 'color'}
            afterAlignment={
              <>
                <StyleRow
                  label={tx('Position')}
                  help={tx("The text box's center on the canvas.")}
                  onReset={() => void props({ transform: { centerX: 0.5, centerY: 0.5 } })}
                >
                  <span className="ts-pair">
                    <NumField
                      value={liveTransform ? liveTransform.centerX : num(transform, 'centerX', 0.5)}
                      min={-1}
                      max={2}
                      digits={3}
                      trailingLabel="X"
                      onCommit={(v) =>
                        animWrite('position', () => props({ transform: { centerX: v } }), (c) => {
                          // `writePosition(setX:)` — the pair keeps Y, X lands as topLeft.
                          const size = valueAt(c, 'scale', playhead) as AnimPair
                          const pos = valueAt(c, 'position', playhead) as AnimPair
                          return { a: v - size.a / 2, b: pos.b }
                        })
                      }
                    />
                    <NumField
                      value={liveTransform ? liveTransform.centerY : num(transform, 'centerY', 0.5)}
                      min={-1}
                      max={2}
                      digits={3}
                      trailingLabel="Y"
                      onCommit={(v) =>
                        animWrite('position', () => props({ transform: { centerY: v } }), (c) => {
                          const size = valueAt(c, 'scale', playhead) as AnimPair
                          const pos = valueAt(c, 'position', playhead) as AnimPair
                          return { a: pos.a, b: v - size.b / 2 }
                        })
                      }
                    />
                  </span>
                  {rail('position')}
                </StyleRow>
                <StyleRow
                  label={tx('Tilt')}
                  help={tx("Perspective tip around the X/Y axes (update_text's transform — set_clip_properties has no tilt keys).")}
                  onReset={() => void run('update_text', { clipIds, transform: { rotationX: 0, rotationY: 0 } })}
                >
                  <span className="ts-pair">
                    <NumField
                      value={num(transform, 'rotationX', 0)}
                      min={-89}
                      max={89}
                      digits={0}
                      suffix="°"
                      trailingLabel="X"
                      onCommit={(v) => void run('update_text', { clipIds, transform: { rotationX: v } })}
                    />
                    <NumField
                      value={num(transform, 'rotationY', 0)}
                      min={-89}
                      max={89}
                      digits={0}
                      suffix="°"
                      trailingLabel="Y"
                      onCommit={(v) => void run('update_text', { clipIds, transform: { rotationY: v } })}
                    />
                  </span>
                </StyleRow>
                <StyleRow
                  label={tx('Rotation')}
                  help={tx('Clockwise degrees around the Z axis.')}
                  onReset={() => void props({ transform: { rotation: 0 } })}
                >
                  <NumField
                    value={liveTransform ? liveTransform.rotation : num(transform, 'rotation', 0)}
                    min={-180}
                    max={180}
                    digits={0}
                    suffix="°"
                    onCommit={(v) => animWrite('rotation', () => props({ transform: { rotation: v } }), () => v)}
                  />
                  {rail('rotation')}
                </StyleRow>
                <StyleRow
                  label={tx('Fill')}
                  help={tx('How the glyphs are painted — solid color, a footage matte, or inverted.')}
                  onReset={() => void run('update_text', { clipIds, fillMode: 'color' })}
                >
                  <select className="ts-sel" value={fillMode} onChange={(e) => void run('update_text', { clipIds, fillMode: e.target.value })}>
                    <option value="color">color</option>
                    <option value="footage">footage</option>
                    <option value="inverted">inverted</option>
                  </select>
                </StyleRow>
              </>
            }
            afterColor={
              <StyleRow label={tx('Opacity')} help={tx('Clip opacity at the playhead.')} onReset={() => void props({ opacity: 1 })}>
                <NumField
                  value={liveOpacity ?? num(primary, 'opacity', 1)}
                  min={0}
                  max={1}
                  digits={2}
                  onCommit={(v) => animWrite('opacity', () => props({ opacity: v }), () => v)}
                />
                {rail('opacity')}
              </StyleRow>
            }
          />

        </>
      )}

      {/* `TextAnimateTab` - its own tab, as in the original. Like
          `captionGroupTextClipIds`, a preset edit lands on every cue of the caption
          group the clip belongs to. */}
      {activeTab === 'animate' && isText && (
          <Section title={tx('Animation')}>
            <label className="field inline">
              <span>{tx('Preset')}</span>
              <select value={String(primary.animation ?? 'none')} onChange={(e) => void run('update_text', { ...animTargets(), animation: e.target.value })}>
                {['none', 'popIn', 'slideUp', 'typewriter', 'wordReveal', 'wordSlide', 'highlightPop', 'highlightBlock',
                  'fadeIn', 'zoomIn', 'wordFade', 'wordPop', 'wordRise', 'wordBounce', 'wordWave', 'wordSpin'].map((a) => (
                  <option key={a} value={a}>{a}</option>
                ))}
              </select>
            </label>
            {perWordPreset(textAnim) && (
              <StyleRow
                label={tx('Highlight')}
                help={tx('The color the active word pops in with.')}
                onReset={() => void run('update_text', { ...animTargets(), highlightColor: rgbaHex(DEFAULT_HIGHLIGHT) })}
              >
                <ColorField value={textHighlight} onCommit={(c) => void run('update_text', { ...animTargets(), highlightColor: rgbaHex(c) })} />
              </StyleRow>
            )}
          </Section>
      )}

      {activeTab === 'adjust' && (
        <>
          <Section title={tx('Colour')}>
          {COLOR_KNOBS.map((k) => (
            <Slider
              key={k.key}
              label={tx(k.label)}
              value={num(color, k.key, COLOR_DEFAULTS[k.key]) as number}
              min={k.min}
              max={k.max}
              step={k.step}
              digits={k.digits}
              onCommit={(v) => void run('apply_color', { clipIds: propsClipIds, [k.key]: v })}
            />
          ))}
          <div className="row">
            <button className="btn" onClick={() => void run('apply_color', { clipIds: propsClipIds, reset: true })}>{tx('Reset grade')}</button>
          </div>
        </Section>

        {/* The Adjust tab's editors, in the original's order after Basic Correction. */}
        <Section title={tx('Curves')}>
          <CurvesBody color={color} clipIds={propsClipIds} run={run} />
        </Section>
        <Section title={tx('Color Wheels')}>
          <WheelsBody color={color} clipIds={propsClipIds} run={run} />
        </Section>
        <Section title={tx('Hue Curves')}>
          <HueBody color={color} clipIds={propsClipIds} run={run} />
        </Section>
        <Section title={tx('LUTs')}>
          <LutBody color={color} clipIds={propsClipIds} run={run} />
        </Section>
        </>
      )}

      {activeTab === 'adjust' && (
        <Section title={tx('Effects')} open={false}>
        {canSample && sampleTarget && (
          // The Adjust tab's **Chroma Key** subgroup header carries the eyedropper;
          // this port's flat Inspector keeps it as the section's first row (the
          // original hides it outside the single-visual-clip shape too).
          <div className="row fx-row">
            <span className="fx-name">{tx('Chroma Key')}</span>
            <button
              className={`btn${chromaSampling ? ' active' : ''}`}
              title={
                chromaSampling
                  ? tx('Cancel key color sampling')
                  : tx('Sample key color: click a colored pixel in the preview')
              }
              onClick={toggleChromaSampling}
            >
              {chromaSampling ? tx('Cancel sampling') : tx('Sample key color')}
            </button>
          </div>
        )}
        <ul className="fx-list">
          {effects.map((fx) => (
            <li key={fx.type}>
              <div className="fx-row">
                <span className="fx-name">{fx.type}</span>
                <button className="icon" title={tx('Enable/bypass')} onClick={() => void run('apply_effect', { clipIds: propsClipIds, effects: [{ type: fx.type, enabled: fx.enabled === false }] })}>
                  {fx.enabled === false ? tx('off') : tx('on')}
                </button>
                <button className="icon danger" title={tx('Remove')} onClick={() => void run('apply_effect', { clipIds: propsClipIds, remove: [fx.type] })}>✕</button>
              </div>
              {Object.entries(descriptorFor(fx.type)?.params ?? {}).map(([param, spec]) => {
                // `writeBlur` — the blur radius is the one effect parameter that carries
                // a keyframe track (`set_keyframes blur`), so it gets the same rail.
                const isBlurRadius = fx.type === 'blur.gaussian' && param === 'radius'
                const writeEffect = (v: number): Promise<unknown> =>
                  run('apply_effect', { clipIds: propsClipIds, effects: [{ type: fx.type, params: { [param]: v } }] })
                return (
                  <Slider
                    key={param}
                    label={spec.label}
                    value={
                      isBlurRadius && rawClip
                        ? Number(valueAt(rawClip, 'blur', playhead))
                        : typeof fx.params?.[param] === 'number'
                          ? (fx.params[param] as number)
                          : spec.def
                    }
                    min={spec.min}
                    max={spec.max}
                    step={(spec.max - spec.min) / 200}
                    digits={2}
                    aside={isBlurRadius ? rail('blur') : undefined}
                    onCommit={(v) =>
                      isBlurRadius ? animWrite('blur', () => writeEffect(v), () => v) : void writeEffect(v)
                    }
                  />
                )
              })}
            </li>
          ))}
        </ul>
        <div className="row">
          <select
            className="fx-add"
            value=""
            onChange={(e) => {
              if (!e.target.value) return
              void run('apply_effect', { clipIds: propsClipIds, effects: [{ type: e.target.value }] })
            }}
          >
            <option value="">{tx('Add effect…')}</option>
            {FX_CATEGORIES.map((cat) => (
              <optgroup key={cat} label={cat}>
                {EFFECT_DESCRIPTORS.filter((d) => d.category === cat).map((d) => (
                  <option key={d.id} value={d.id}>{d.display}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        {/* The Adjust tab's last Effects row: `Invert Colors` as a section-level toggle. */}
        <div className="row">
          <Toggle
            label={tx('Invert Colors')}
            value={invertOn}
            onCommit={(v) =>
              void run(
                'apply_effect',
                v
                  ? { clipIds: propsClipIds, effects: [{ type: 'stylize.invert', enabled: true }] }
                  : { clipIds: propsClipIds, remove: ['stylize.invert'] }
              )
            }
          />
        </div>
        </Section>
      )}

      {timeline && <div className="insp-foot">{tx('Timeline')}: {timeline.name || tx('Untitled')}</div>}
    </aside>
  )
}

// --------------------------------------------------------------------------
// Adjust editors — the Adjust tab's Curves / Color Wheels / Hue Curves / LUTs
// --------------------------------------------------------------------------

type RunFn = ReturnType<typeof useStore.getState>['run']

const rowNum = (row: Record<string, unknown> | null, key: string, fallback: number): number => {
  const v = row?.[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

const clampUnit = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)
const round3 = (v: number): number => Math.round(v * 1000) / 1000

const ADJUST_HINT = 'Drag to add or shape a point · double-click to remove'

const TONE_CURVE_ROWS = [
  { arg: 'masterCurve', label: 'Y', color: '#e7e9ee' },
  { arg: 'redCurve', label: 'R', color: '#ff382e' },
  { arg: 'greenCurve', label: 'G', color: '#52d15c' },
  { arg: 'blueCurve', label: 'B', color: '#528fff' }
] as const

const TONE_CURVE_KEYS = TONE_CURVE_ROWS.map((r) => r.arg)

/** `color.masterCurve` (an `[[x,y]]` list) → sorted points; an untouched channel is identity. */
function readToneCurve(color: Record<string, unknown>, key: string): Pt[] {
  const raw = color[key]
  const out: Pt[] = []
  if (Array.isArray(raw)) {
    for (const row of raw) {
      if (
        Array.isArray(row) &&
        typeof row[0] === 'number' &&
        typeof row[1] === 'number' &&
        Number.isFinite(row[0]) &&
        Number.isFinite(row[1])
      ) {
        out.push({ x: clampUnit(row[0]), y: clampUnit(row[1]) })
      }
    }
  }
  if (!out.length) return [{ x: 0, y: 0 }, { x: 1, y: 1 }]
  return out.sort((a, b) => a.x - b.x)
}

function CurvesBody({
  color,
  clipIds,
  run
}: {
  color: Record<string, unknown>
  clipIds: string[]
  run: RunFn
}): JSX.Element {
  const [ci, setCi] = useState(0)
  const row = TONE_CURVE_ROWS[ci]
  const pts = readToneCurve(color, row.arg)
  const hasCurve = TONE_CURVE_KEYS.some((k) => Array.isArray(color[k]) && (color[k] as unknown[]).length > 0)
  return (
    <>
      <div className="adj-seg">
        {TONE_CURVE_ROWS.map((r, i) => (
          <button key={r.arg} className={i === ci ? 'active' : ''} onClick={() => setCi(i)}>
            {r.label}
          </button>
        ))}
      </div>
      <CurveEditor
        mode="linear"
        line={row.color}
        dot={row.color}
        points={pts}
        onCommit={(next) => {
          const sorted = [...next].sort((a, b) => a.x - b.x)
          // `CurveEditorView.emit` — identity collapses to [] so the effect drops out.
          const identity =
            sorted.length === 2 &&
            sorted[0].x === 0 &&
            sorted[0].y === 0 &&
            sorted[1].x === 1 &&
            sorted[1].y === 1
          void run('apply_color', {
            clipIds,
            [row.arg]: identity ? [] : sorted.map((p) => [round3(p.x), round3(p.y)])
          })
        }}
      />
      <div className="adj-hint">{tx(ADJUST_HINT)}</div>
      {hasCurve && (
        <div className="row">
          <button
            className="btn"
            title={tx('Clear all four tone curves')}
            onClick={() =>
              void run('apply_color', { clipIds, masterCurve: [], redCurve: [], greenCurve: [], blueCurve: [] })
            }
          >
            {tx('Reset')}
          </button>
        </div>
      )}
    </>
  )
}

const WHEEL_ZONES = [
  { title: 'Lift', hueKey: 'shadowsHue', amtKey: 'shadowsAmount', masterKey: 'shadowsLum', min: -0.5, max: 0.5, def: 0 },
  { title: 'Gamma', hueKey: 'midsHue', amtKey: 'midsAmount', masterKey: 'midsGamma', min: 0.5, max: 2, def: 1 },
  { title: 'Gain', hueKey: 'highsHue', amtKey: 'highsAmount', masterKey: 'highsGain', min: 0.5, max: 1.5, def: 1 }
] as const

function WheelsBody({
  color,
  clipIds,
  run
}: {
  color: Record<string, unknown>
  clipIds: string[]
  run: RunFn
}): JSX.Element {
  const hasWheels = WHEEL_ZONES.some(
    (z) => rowNum(color, z.amtKey, 0) !== 0 || rowNum(color, z.masterKey, z.def) !== z.def
  )
  return (
    <>
      <div className="wheels-grid">
        {WHEEL_ZONES.map((z) => {
          const hue = rowNum(color, z.hueKey, 0)
          const amt = rowNum(color, z.amtKey, 0)
          const rad = (hue * Math.PI) / 180
          return (
            <div className="wheel-col" key={z.masterKey}>
              <span className="wheel-title">{tx(z.title)}</span>
              <WheelPad
                x={amt * Math.cos(rad)}
                y={amt * Math.sin(rad)}
                onCommit={(px, py) => {
                  const r = Math.min(1, Math.hypot(px, py))
                  const deg = r <= 1e-6 ? 0 : Math.round(((Math.atan2(py, px) * 180) / Math.PI + 360) % 360)
                  // Pad axes go in one call, so a drag stays a single undo entry.
                  void run('apply_color', { clipIds, [z.hueKey]: deg, [z.amtKey]: round3(r) })
                }}
              />
              <Slider
                label=""
                value={rowNum(color, z.masterKey, z.def)}
                min={z.min}
                max={z.max}
                step={0.01}
                digits={2}
                onCommit={(v) => void run('apply_color', { clipIds, [z.masterKey]: v })}
              />
            </div>
          )
        })}
      </div>
      {hasWheels && (
        <div className="row">
          <button
            className="btn"
            title={tx('Neutralise the three wheels')}
            onClick={() =>
              void run('apply_color', {
                clipIds,
                shadowsHue: 0,
                shadowsAmount: 0,
                shadowsLum: 0,
                midsHue: 0,
                midsAmount: 0,
                midsGamma: 1,
                highsHue: 0,
                highsAmount: 0,
                highsGain: 1
              })
            }
          >
            {tx('Reset')}
          </button>
        </div>
      )}
    </>
  )
}

const HUE_CURVE_ROWS: { key: HueCurveKey; label: string }[] = [
  { key: 'hueVsHue', label: 'Hue' },
  { key: 'hueVsSat', label: 'Sat' },
  { key: 'hueVsLum', label: 'Luma' }
]

function HueBody({
  color,
  clipIds,
  run
}: {
  color: Record<string, unknown>
  clipIds: string[]
  run: RunFn
}): JSX.Element {
  const [ci, setCi] = useState(0)
  const row = HUE_CURVE_ROWS[ci]
  const hc = color.hueCurves as { targets?: HueTargetRow[] } | undefined
  const targets = hc && Array.isArray(hc.targets) ? hc.targets : undefined
  const pts = hueCurvePoints(targets, row.key)
  const allNeutral = pts.every((p) => Math.abs(p.y - 0.5) < 1e-4)
  // Neutral bins are storage, not handles: an edited channel shows only its shifted bins,
  // a fresh one shows `HueCurves.defaultPoints` — the six evenly spaced dots.
  const handles = allNeutral
    ? (p: Pt) => Math.abs(p.x * 6 - Math.round(p.x * 6)) < 1e-6 && p.x <= 5 / 6 + 1e-9
    : (p: Pt) => Math.abs(p.y - 0.5) >= 1e-4
  return (
    <>
      <div className="adj-seg">
        {HUE_CURVE_ROWS.map((r, i) => (
          <button key={r.key} className={i === ci ? 'active' : ''} onClick={() => setCi(i)}>
            {tx(r.label)}
          </button>
        ))}
      </div>
      <CurveEditor
        mode="cyclic"
        spectrum
        line="#e7e9ee"
        dot="#e7e9ee"
        points={pts}
        handles={handles}
        neutralRemove
        onCommit={(next) => {
          const neutral = next.every((p) => Math.abs(p.y - 0.5) < 1e-4)
          void run('apply_color', {
            clipIds,
            hueCurvesRaw: {
              [row.key]: neutral ? [] : next.map((p) => [round3(p.x), round3(p.y)])
            }
          })
        }}
      />
      <div className="adj-hint">{tx(ADJUST_HINT)}</div>
      {targets && targets.length > 0 && (
        <div className="row">
          <button
            className="btn"
            title={tx('Clear all three hue curves')}
            onClick={() =>
              void run('apply_color', { clipIds, hueCurvesRaw: { hueVsHue: [], hueVsSat: [], hueVsLum: [] } })
            }
          >
            {tx('Reset')}
          </button>
        </div>
      )}
    </>
  )
}

function LutBody({ color, clipIds, run }: { color: Record<string, unknown>; clipIds: string[]; run: RunFn }): JSX.Element {
  const lut = (color.lut ?? null) as { path?: string; strength?: number } | null
  const path = lut && typeof lut.path === 'string' && lut.path ? lut.path : null
  const strength = lut && typeof lut.strength === 'number' && Number.isFinite(lut.strength) ? lut.strength : 1
  const [busy, setBusy] = useState(false)
  const choose = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      // `chooseLUT` — the original's NSOpenPanel restricted to .cube files; `apply_color`
      // copies the pick into <project>/media/luts so it survives saves.
      const files = await window.palmier.openFiles({
        title: 'Choose a .cube LUT file',
        filters: [{ name: 'LUT', extensions: ['cube'] }],
        properties: ['openFile']
      })
      const file = files?.[0]
      if (file) await run('apply_color', { clipIds, lut: { path: file, strength } })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="lut-row">
        <span className="lut-label">{tx('File')}</span>
        <button className="btn lut-file" title={path ?? tx('Choose a .cube LUT file')} onClick={() => void choose()}>
          {path ? path.split(/[\\/]/).pop() : tx('Choose…')}
        </button>
        {path && (
          <button className="btn" title={tx('Remove the LUT')} onClick={() => void run('apply_color', { clipIds, lut: {} })}>
            {tx('Remove')}
          </button>
        )}
      </div>
      {path && (
        <Slider
          label={tx('Intensity')}
          value={Math.round(strength * 100)}
          min={0}
          max={100}
          step={1}
          digits={0}
          onCommit={(v) => void run('apply_color', { clipIds, lut: { strength: v / 100 } })}
        />
      )}
    </>
  )
}

function descriptorFor(type: string): EffectDescriptor | undefined {
  return EFFECT_DESCRIPTORS.find((d) => d.id === type)
}
