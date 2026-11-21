/**
 * Text style controls — the port of `Inspector/Components/TextStyleControls.swift` and
 * the row widgets it composes (`InspectorRow`, `ScrubbableNumberField`, `FontPickerField`,
 * `ColorField`, `TextStyleTraitButtons`, `EditorPanelGroup`).
 *
 * The Captions tab hosts them (its Style section, with the caption Position row
 * injected after the alignment row exactly like the original's `afterAlignment` slot)
 * and the Inspector's Text panel mounts the same component (with the TextTab rows —
 * Position / Tilt / Rotation / Fill — in that slot and Opacity after Color). Rows are
 * label + trailing control + a per-row reset (`InspectorRow`'s `onReset`), the three
 * decoration groups are collapsible with an enable switch and a header reset, and every
 * value goes through `onStyle` — in the Captions tab that is local state, so styling
 * never costs an undo step: the one door is `add_captions`, which receives the same
 * style object Generate will use (the original's `TextStyleEditingActions` without the
 * `fitToContent` refit — the Captions config has no refit trigger; the Inspector's
 * `onStyle` diffs against the clip and commits `update_text`, whose auto-fit plays it).
 *
 * The font menu lists families Windows actually ships. The original picks from
 * BundledFonts + NSFontManager's system list; this build bundles no font files, so the
 * picker offers the real installed system families instead (canvas text falls back
 * per family if one is absent).
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { FontCase, RGBA, TextAlignment, TextAnimationPreset, TextStyle } from '@shared/model'
import { t as tx } from './i18n'

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

const hex2 = (n: number): string =>
  Math.round(clamp(n, 0, 1) * 255)
    .toString(16)
    .padStart(2, '0')

/** `#RRGGBBAA` — the exact string shape `parseColorHex` accepts (8 digits carry alpha). */
export const rgbaHex = (c: RGBA): string => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${hex2(c.a)}`

/** `#RRGGBB` for `<input type="color">`. */
const rgbHex = (c: RGBA): string => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`

/** `TextAnimation.defaultHighlight` — the per-word highlight the gallery previews with. */
export const DEFAULT_HIGHLIGHT: RGBA = { r: 1, g: 0.85, b: 0, a: 1 }

/**
 * `TextAnimation.Preset.usesHighlight` — only the per-word presets carry one. The
 * original four plus the port's six word-level additions.
 */
export const perWordPreset = (p: TextAnimationPreset): boolean =>
  p === 'wordReveal' || p === 'wordSlide' || p === 'highlightPop' || p === 'highlightBlock' ||
  p === 'wordFade' || p === 'wordPop' || p === 'wordRise' || p === 'wordBounce' || p === 'wordWave' || p === 'wordSpin'

// ---------------------------------------------------------------------------
// InspectorRow / ScrubbableNumberField
// ---------------------------------------------------------------------------

/** `InspectorRow` — fixed label column, trailing control, optional per-row reset. */
export function Row(props: { label: string; help?: string; onReset?: () => void; children: ReactNode }): JSX.Element {
  return (
    <div className="ts-row">
      <span className="ts-lbl" title={props.help}>
        {props.label}
      </span>
      <span className="ts-trail">{props.children}</span>
      {props.onReset && (
        <button className="ts-reset" title={`Reset: ${props.label}`} onClick={props.onReset}>
          ↺
        </button>
      )}
    </div>
  )
}

/**
 * `ScrubbableNumberField` — commit on blur/Enter, Escape reverts, clamped to the range.
 * `displayMultiplier` scales what is shown (Width ×100 → "%", the caption Position row
 * × the canvas length → px); `trailingLabel` is the axis letter the pair fields carry.
 * Drag-scrubbing is not ported — every numeric field in this build commits by typing,
 * like the port's existing `NumField`. The suffix lives *beside* the input, never in
 * the editable value: inside it, every keystroke re-appended it, so typing into Width
 * grew "99%" into "9%%99%" and `Number()` never parsed a commit. The arrows step by
 * `step` display units (default 10^-digits), for values that are easier to nudge than
 * to type.
 */
export function NumField(props: {
  value: number
  min: number
  max: number
  digits: number
  displayMultiplier?: number
  suffix?: string
  trailingLabel?: string
  step?: number
  onCommit: (v: number) => void
}): JSX.Element {
  const mult = props.displayMultiplier ?? 1
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? (props.value * mult).toFixed(props.digits)
  /** Strip decoration a paste may carry ("%", units) — keep the number. */
  const parse = (raw: string): number | null => {
    const n = Number(raw.replace(/[^0-9eE.+-]/g, ''))
    return Number.isFinite(n) ? n : null
  }
  const tidy = (n: number): number => Math.round(n * 1e6) / 1e6
  const commit = (): void => {
    const raw = draft
    setDraft(null)
    if (raw === null) return
    const n = parse(raw)
    if (n === null) return
    const next = clamp(tidy(n / mult), props.min, props.max)
    if (next !== props.value) props.onCommit(next)
  }
  const bump = (dir: 1 | -1): void => {
    setDraft(null) // an explicit arrow press wins over a pending edit (blur commits it first)
    const step = props.step ?? Math.pow(10, -props.digits)
    const next = clamp(tidy(tidy(props.value * mult) + dir * step) / mult, props.min, props.max)
    if (next !== props.value) props.onCommit(next)
  }
  return (
    <span className="ts-num">
      <input
        className="fld-num"
        value={shown}
        inputMode="decimal"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') setDraft(null)
        }}
      />
      {props.suffix && <span className="ts-sfx">{props.suffix}</span>}
      <span className="ts-steps">
        <button className="ts-step" type="button" tabIndex={-1} aria-label={tx('Increase')} onClick={() => bump(1)}>
          ▲
        </button>
        <button className="ts-step" type="button" tabIndex={-1} aria-label={tx('Decrease')} onClick={() => bump(-1)}>
          ▼
        </button>
      </span>
      {props.trailingLabel && <span className="ts-axis">{props.trailingLabel}</span>}
    </span>
  )
}

// ---------------------------------------------------------------------------
// ColorField
// ---------------------------------------------------------------------------

/**
 * `ColorField` — a swatch over a small popover (`NSColorPanel`'s stand-in): the color
 * itself plus, when `supportsOpacity`, an alpha slider. Rows whose model keeps opacity
 * elsewhere (Shadow/Background have their own Opacity row) pass
 * `supportsOpacity: false`, exactly like the original's `preservesOpacity`.
 */
export function ColorField(props: { value: RGBA; onCommit: (c: RGBA) => void; supportsOpacity?: boolean }): JSX.Element {
  const supportsOpacity = props.supportsOpacity !== false
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])

  return (
    <span className="ts-color" ref={wrapRef}>
      <button
        className="ts-swatch"
        style={{ background: rgbaHex(props.value) }}
        title={tx('Choose color')}
        onClick={() => setOpen((o) => !o)}
      />
      {open && (
        <span className="ts-color-pop">
          <input
            type="color"
            value={rgbHex(props.value)}
            onChange={(e) => {
              const h = e.target.value
              props.onCommit({
                r: parseInt(h.slice(1, 3), 16) / 255,
                g: parseInt(h.slice(3, 5), 16) / 255,
                b: parseInt(h.slice(5, 7), 16) / 255,
                a: props.value.a
              })
            }}
          />
          {supportsOpacity && (
            <label className="ts-alpha">
              <span>{tx('Opacity')}</span>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(props.value.a * 100)}
                onChange={(e) => props.onCommit({ ...props.value, a: Number(e.target.value) / 100 })}
              />
            </label>
          )}
          <span className="ts-hex">{rgbaHex(props.value)}</span>
        </span>
      )}
    </span>
  )
}

// ---------------------------------------------------------------------------
// FontPickerField
// ---------------------------------------------------------------------------

/**
 * Families Windows 10/11 ships in the box — the honest stand-in for the original's
 * BundledFonts "Featured" list plus NSFontManager's system list. Canvas text renders
 * with `ctx.font = …px "Family"` so each name resolves to the installed face (and
 * falls back cleanly when one is missing).
 */
const FONT_FAMILIES = [
  'Arial', 'Arial Black', 'Bahnschrift', 'Calibri', 'Calibri Light', 'Cambria', 'Candara',
  'Comic Sans MS', 'Consolas', 'Constantia', 'Corbel', 'Courier New', 'Franklin Gothic Medium',
  'Gabriola', 'Gadugi', 'Georgia', 'Impact', 'Ink Free', 'Lucida Console', 'Lucida Sans Unicode',
  'Malgun Gothic', 'Microsoft JhengHei', 'Microsoft New Tai Lue', 'Microsoft PhagsPa',
  'Microsoft Sans Serif', 'Microsoft Tai Le', 'Microsoft YaHei', 'Microsoft Yi Baiti',
  'Palatino Linotype', 'Segoe Print', 'Segoe Script', 'Segoe UI', 'Segoe UI Emoji',
  'Segoe UI Symbol', 'SimSun', 'Sitka', 'Sylfaen', 'Tahoma', 'Times New Roman',
  'Trebuchet MS', 'Verdana', 'Yu Gothic'
]

/**
 * `FontPickerField` — menu button whose items render in their own face. Hovering an
 * item live-previews it (`onPreview`), picking commits (`onChange`), and closing
 * without a pick restores the font captured when the menu opened (`onCancel`), the
 * `FontMenuHandler` didPick/willHighlight/menuDidClose trio. Escape closes the menu
 * and is swallowed there, so the editor's Escape chain never fires underneath it.
 */
export function FontPickerField(props: {
  current: string | null
  onPreview: (name: string) => void
  onChange: (name: string) => void
  onCancel: (original: string | null) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const originalRef = useRef<string | null>(props.current)
  const lastPreviewRef = useRef<string | null>(null)
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  // The Escape/outside-click handlers live in an effect keyed on `open`, so they would
  // otherwise call the `onCancel` closure captured when the menu opened — whose style
  // still reads the pre-hover font, making its "only restore if it changed" guard skip
  // the restore. Always call through the latest props.
  const propsRef = useRef(props)
  propsRef.current = props

  const close = (picked: boolean): void => {
    setOpen(false)
    lastPreviewRef.current = null
    if (!picked) propsRef.current.onCancel(originalRef.current)
  }

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) close(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  return (
    <span className="ts-font" ref={wrapRef}>
      <button
        className="ts-font-btn"
        title={tx('Font')}
        onClick={() => {
          if (open) {
            close(false)
            return
          }
          originalRef.current = props.current
          lastPreviewRef.current = null
          setOpen(true)
        }}
      >
        <span className="ts-font-name">{props.current ?? tx('Mixed')}</span>
        <span className="ts-chev">▾</span>
      </button>
      {open && (
        <span className="ts-font-menu">
          <span className="ts-font-head">{tx('All fonts')}</span>
          {FONT_FAMILIES.map((f) => (
            <button
              key={f}
              className={`ts-font-item${props.current === f ? ' on' : ''}`}
              style={{ fontFamily: f }}
              onMouseEnter={() => {
                if (lastPreviewRef.current === f) return
                lastPreviewRef.current = f
                props.onPreview(f)
              }}
              onClick={() => {
                props.onChange(f)
                close(true)
              }}
            >
              <span className="ts-check">{props.current === f ? '✓' : ''}</span>
              {f}
            </button>
          ))}
        </span>
      )}
    </span>
  )
}

// ---------------------------------------------------------------------------
// TextStyleTraitButtons
// ---------------------------------------------------------------------------

type TraitKey = 'isBold' | 'isItalic' | 'isUnderlined' | 'isStruckThrough' | 'isOverlined'

const TRAITS: { key: TraitKey; glyph: string; title: string; style: CSSProperties }[] = [
  { key: 'isBold', glyph: 'B', title: 'Bold', style: { fontWeight: 700 } },
  { key: 'isItalic', glyph: 'I', title: 'Italic', style: { fontStyle: 'italic' } },
  { key: 'isUnderlined', glyph: 'U', title: 'Underline', style: { textDecoration: 'underline' } },
  { key: 'isStruckThrough', glyph: 'S', title: 'Strikethrough', style: { textDecoration: 'line-through' } },
  { key: 'isOverlined', glyph: 'O', title: 'Overline', style: { textDecoration: 'overline' } }
]

/** `TextStyleTraitButtons` — the five trait toggles (single-style here, so no mixed state). */
export function TraitButtons(props: {
  style: TextStyle
  onTrait: (patch: Partial<Pick<TextStyle, TraitKey>>) => void
}): JSX.Element {
  return (
    <span className="ts-traits">
      {TRAITS.map((t) => (
        <button
          key={t.key}
          className={`ts-trait${props.style[t.key] ? ' on' : ''}`}
          title={tx(t.title)}
          onClick={() => props.onTrait({ [t.key]: !props.style[t.key] })}
        >
          <span style={t.style}>{t.glyph}</span>
        </button>
      ))}
    </span>
  )
}

// ---------------------------------------------------------------------------
// EditorPanelGroup stand-in
// ---------------------------------------------------------------------------

/**
 * `EditorPanelGroup` — collapsible group header (chevron + title) with the decoration
 * groups' enable switch and header reset riding on the right. `open === false` collapses;
 * the `insp-section` chrome is the same one the Inspector's sections use.
 */
function TsGroup(props: {
  title: string
  open: boolean
  onToggle: () => void
  onReset?: () => void
  enabled?: boolean
  onEnabled?: (v: boolean) => void
  children: ReactNode
}): JSX.Element {
  return (
    <section className="insp-section">
      <div className="insp-headrow">
        <button className="insp-head" onClick={props.onToggle}>
          <span className={`chev ${props.open ? 'open' : ''}`}>▸</span>
          {props.title}
        </button>
        <span className="ts-aside" onMouseDown={(e) => e.stopPropagation()}>
          {props.onEnabled && (
            <input
              type="checkbox"
              className="ts-en"
              checked={props.enabled ?? false}
              title={props.title}
              onChange={(e) => props.onEnabled?.(e.target.checked)}
            />
          )}
          {props.onReset && (
            <button className="ts-reset" title={`Reset: ${props.title}`} onClick={props.onReset}>
              ↺
            </button>
          )}
        </span>
      </div>
      {props.open && <div className="insp-body">{props.children}</div>}
    </section>
  )
}

// ---------------------------------------------------------------------------
// TextStyleControls
// ---------------------------------------------------------------------------

type NumKey = 'fontSize' | 'widthScale' | 'heightScale' | 'tracking' | 'lineSpacing' | 'blur'

export interface TextStyleControlsProps {
  style: TextStyle
  defaults: TextStyle
  /** `TextStyleEditingActions.commit` (this port has no live-apply pass: state is local). */
  onStyle: (mut: (s: TextStyle) => TextStyle) => void
  /**
   * The font menu's `onPreview` / `onCancel` target — defaults to `onStyle`, which is
   * right where `onStyle` writes local state (Captions previews its sample live). The
   * Inspector's `onStyle` is a tool call, so it passes a no-op here: that build has no
   * live-apply pass, and a hover must not become an undoable edit per menu item.
   */
  onStylePreview?: (mut: (s: TextStyle) => TextStyle) => void
  /** The Style group's `styleExpanded` binding. */
  styleOpen: boolean
  onStyleOpen: () => void
  /** Outline/Shadow/Background start open (Inspector) or closed (Captions). */
  groupsOpenByDefault?: boolean
  /** `showsColorControl` — the original hides Color when the fill is inverted. */
  showsColorControl?: boolean
  /** `showsSolidFillControls` — the original hides the decoration groups off solid fill. */
  showsSolidFillControls?: boolean
  /** Captions injects its Position row after Alignment. */
  afterAlignment?: ReactNode
  /** The Inspector's Opacity row rides between Color and Blur, as in `TextTab`. */
  afterColor?: ReactNode
}

export function TextStyleControls(props: TextStyleControlsProps): JSX.Element {
  const { style, defaults, onStyle } = props
  const set = (patch: Partial<TextStyle>): void => onStyle((s) => ({ ...s, ...patch }))
  const preview = props.onStylePreview ?? onStyle
  const previewSet = (patch: Partial<TextStyle>): void => preview((s) => ({ ...s, ...patch }))
  const openDefault = props.groupsOpenByDefault !== false
  const [groups, setGroups] = useState(() => ({
    outline: openDefault,
    shadow: openDefault,
    background: openDefault
  }))
  const toggleGroup = (k: 'outline' | 'shadow' | 'background'): void =>
    setGroups((g) => ({ ...g, [k]: !g[k] }))

  const patchBorder = (p: Partial<TextStyle['border']>): void =>
    onStyle((s) => ({ ...s, border: { ...s.border, ...p } }))
  const patchShadow = (p: Partial<TextStyle['shadow']>): void =>
    onStyle((s) => ({ ...s, shadow: { ...s.shadow, ...p } }))
  const patchShadowColor = (p: Partial<RGBA>): void =>
    onStyle((s) => ({ ...s, shadow: { ...s.shadow, color: { ...s.shadow.color, ...p } } }))
  const patchBackground = (p: Partial<TextStyle['background']>): void =>
    onStyle((s) => ({ ...s, background: { ...s.background, ...p } }))
  const patchBackgroundColor = (p: Partial<RGBA>): void =>
    onStyle((s) => ({ ...s, background: { ...s.background, color: { ...s.background.color, ...p } } }))

  const plain = (
    label: string,
    key: NumKey,
    min: number,
    max: number,
    digits: number,
    suffix?: string,
    displayMultiplier?: number
  ): JSX.Element => (
    <Row label={label} onReset={() => onStyle((s) => ({ ...s, [key]: defaults[key] }))}>
      <NumField
        value={style[key]}
        min={min}
        max={max}
        digits={digits}
        suffix={suffix}
        displayMultiplier={displayMultiplier}
        onCommit={(n) => onStyle((s) => ({ ...s, [key]: n }))}
      />
    </Row>
  )

  const pair = (
    label: string,
    xv: number,
    yv: number,
    min: number,
    max: number,
    digits: number,
    commit: (axis: 'x' | 'y', n: number) => void,
    reset: () => void
  ): JSX.Element => (
    <Row label={label} onReset={reset}>
      <span className="ts-pair">
        <NumField value={xv} min={min} max={max} digits={digits} trailingLabel="X" onCommit={(n) => commit('x', n)} />
        <NumField value={yv} min={min} max={max} digits={digits} trailingLabel="Y" onCommit={(n) => commit('y', n)} />
      </span>
    </Row>
  )

  const offWhen = (enabled: boolean): string => (enabled ? '' : ' ts-off')

  return (
    <>
      <TsGroup title={tx('Style')} open={props.styleOpen} onToggle={props.onStyleOpen}>
        <Row label={tx('Font')} onReset={() => set({ fontName: defaults.fontName })}>
          <FontPickerField
            current={style.fontName}
            onPreview={(n) => previewSet({ fontName: n })}
            onChange={(n) => set({ fontName: n })}
            onCancel={(original) => {
              if (original !== null && original !== style.fontName) previewSet({ fontName: original })
            }}
          />
        </Row>
        <Row
          label={tx('Style')}
          onReset={() =>
            set({
              isBold: defaults.isBold,
              isItalic: defaults.isItalic,
              isUnderlined: defaults.isUnderlined,
              isStruckThrough: defaults.isStruckThrough,
              isOverlined: defaults.isOverlined
            })
          }
        >
          <TraitButtons style={style} onTrait={(p) => set(p)} />
        </Row>
        {plain(tx('Size'), 'fontSize', 12, 300, 0, ' pt')}
        {plain(tx('Width'), 'widthScale', 0.1, 10, 0, '%', 100)}
        {plain(tx('Height'), 'heightScale', 0.1, 10, 0, '%', 100)}
        {plain(tx('Tracking'), 'tracking', -20, 100, 1, ' pt')}
        {plain(tx('Line Spacing'), 'lineSpacing', -100, 300, 1, ' pt')}
        <Row label={tx('Font Case')} onReset={() => set({ fontCase: defaults.fontCase })}>
          <select
            className="ts-sel"
            value={style.fontCase}
            onChange={(e) => set({ fontCase: e.target.value as FontCase })}
          >
            <option value="mixed">{tx('Mixed')}</option>
            <option value="uppercase">{tx('UPPERCASE')}</option>
            <option value="lowercase">{tx('lowercase')}</option>
          </select>
        </Row>
        <Row label={tx('Alignment')} onReset={() => set({ alignment: defaults.alignment })}>
          <span className="ts-seg">
            {(['left', 'center', 'right'] as TextAlignment[]).map((a) => (
              <button
                key={a}
                className={`ts-seg-btn${style.alignment === a ? ' on' : ''}`}
                title={`Align ${a}`}
                onClick={() => set({ alignment: a })}
              >
                {alignIcon(a)}
              </button>
            ))}
          </span>
        </Row>
        {props.afterAlignment}
        {props.showsColorControl !== false && (
          <Row label={tx('Color')} onReset={() => set({ color: defaults.color })}>
            <ColorField value={style.color} onCommit={(c) => set({ color: c })} />
          </Row>
        )}
        {props.afterColor}
        {plain(tx('Blur'), 'blur', 0, 100, 0, ' px')}
      </TsGroup>

      {props.showsSolidFillControls !== false && (
        <>
          <TsGroup
            title={tx('Outline')}
            open={groups.outline}
            onToggle={() => toggleGroup('outline')}
            onReset={() => patchBorder(defaults.border)}
            enabled={style.border.enabled}
            onEnabled={(v) => patchBorder({ enabled: v })}
          >
            <div className={offWhen(style.border.enabled)}>
              <Row label={tx('Color')} onReset={() => patchBorder({ color: defaults.border.color })}>
                <ColorField value={style.border.color} onCommit={(c) => patchBorder({ color: c })} />
              </Row>
              <Row label={tx('Width')} onReset={() => patchBorder({ width: defaults.border.width })}>
                <NumField
                  value={style.border.width}
                  min={0}
                  max={40}
                  digits={1}
                  suffix=" pt"
                  onCommit={(n) => patchBorder({ width: n })}
                />
              </Row>
            </div>
          </TsGroup>

          <TsGroup
            title={tx('Shadow')}
            open={groups.shadow}
            onToggle={() => toggleGroup('shadow')}
            onReset={() => patchShadow(defaults.shadow)}
            enabled={style.shadow.enabled}
            onEnabled={(v) => patchShadow({ enabled: v })}
          >
        <div className={offWhen(style.shadow.enabled)}>
          <Row
            label={tx('Color')}
            onReset={() => patchShadowColor({ r: defaults.shadow.color.r, g: defaults.shadow.color.g, b: defaults.shadow.color.b })}
          >
            <ColorField value={style.shadow.color} onCommit={(c) => patchShadowColor({ r: c.r, g: c.g, b: c.b })} supportsOpacity={false} />
          </Row>
          <Row label={tx('Opacity')} onReset={() => patchShadowColor({ a: defaults.shadow.color.a })}>
            <NumField
              value={style.shadow.color.a}
              min={0}
              max={1}
              digits={0}
              displayMultiplier={100}
              suffix="%"
              onCommit={(n) => patchShadowColor({ a: n })}
            />
          </Row>
          {pair(
            tx('Offset'),
            style.shadow.offsetX,
            style.shadow.offsetY,
            -200,
            200,
            1,
            (axis, n) => (axis === 'x' ? patchShadow({ offsetX: n }) : patchShadow({ offsetY: n })),
            () => patchShadow({ offsetX: defaults.shadow.offsetX, offsetY: defaults.shadow.offsetY })
          )}
          <Row label={tx('Blur')} onReset={() => patchShadow({ blur: defaults.shadow.blur })}>
            <NumField
              value={style.shadow.blur}
              min={0}
              max={100}
              digits={1}
              suffix=" pt"
              onCommit={(n) => patchShadow({ blur: n })}
            />
          </Row>
        </div>
      </TsGroup>

      <TsGroup
        title={tx('Background')}
        open={groups.background}
        onToggle={() => toggleGroup('background')}
        onReset={() => patchBackground(defaults.background)}
        enabled={style.background.enabled}
        onEnabled={(v) => patchBackground({ enabled: v })}
      >
        <div className={offWhen(style.background.enabled)}>
          <Row
            label={tx('Color')}
            onReset={() => patchBackgroundColor({ r: defaults.background.color.r, g: defaults.background.color.g, b: defaults.background.color.b })}
          >
            <ColorField value={style.background.color} onCommit={(c) => patchBackgroundColor({ r: c.r, g: c.g, b: c.b })} supportsOpacity={false} />
          </Row>
          <Row label={tx('Opacity')} onReset={() => patchBackgroundColor({ a: defaults.background.color.a })}>
            <NumField
              value={style.background.color.a}
              min={0}
              max={1}
              digits={0}
              displayMultiplier={100}
              suffix="%"
              onCommit={(n) => patchBackgroundColor({ a: n })}
            />
          </Row>
          {pair(
            tx('Padding'),
            style.background.paddingX,
            style.background.paddingY,
            0,
            300,
            1,
            (axis, n) => (axis === 'x' ? patchBackground({ paddingX: n }) : patchBackground({ paddingY: n })),
            () => patchBackground({ paddingX: defaults.background.paddingX, paddingY: defaults.background.paddingY })
          )}
          {pair(
            tx('Center'),
            style.background.offsetX,
            style.background.offsetY,
            -500,
            500,
            1,
            (axis, n) => (axis === 'x' ? patchBackground({ offsetX: n }) : patchBackground({ offsetY: n })),
            () => patchBackground({ offsetX: defaults.background.offsetX, offsetY: defaults.background.offsetY })
          )}
          <Row label={tx('Corner Radius')} onReset={() => patchBackground({ cornerRadius: defaults.background.cornerRadius })}>
            <NumField
              value={style.background.cornerRadius}
              min={0}
              max={300}
              digits={1}
              suffix=" pt"
              onCommit={(n) => patchBackground({ cornerRadius: n })}
            />
          </Row>
          <Row label={tx('Outline Color')} onReset={() => patchBackground({ outlineColor: defaults.background.outlineColor })}>
            <ColorField value={style.background.outlineColor} onCommit={(c) => patchBackground({ outlineColor: c })} />
          </Row>
          <Row label={tx('Outline Width')} onReset={() => patchBackground({ outlineWidth: defaults.background.outlineWidth })}>
            <NumField
              value={style.background.outlineWidth}
              min={0}
              max={40}
              digits={1}
              suffix=" pt"
              onCommit={(n) => patchBackground({ outlineWidth: n })}
            />
          </Row>
        </div>
          </TsGroup>
        </>
      )}
    </>
  )
}

/** Three bar rows, aligned — the segmented control's `text.alignleft/center/right`. */
function alignIcon(a: TextAlignment): JSX.Element {
  const widths = a === 'left' ? [12, 8, 10] : a === 'center' ? [10, 12, 8] : [10, 8, 12]
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      {widths.map((w, i) => (
        <rect
          key={i}
          x={a === 'left' ? 2 : a === 'right' ? 14 - w : (16 - w) / 2}
          y={3.6 + i * 3.4}
          width={w}
          height="1.8"
          rx="0.9"
          fill="currentColor"
        />
      ))}
    </svg>
  )
}
