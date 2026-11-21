/**
 * Text measurement — the Windows stand-in for `Sources/PalmierPro/Models/TextLayout.swift`.
 *
 * CoreText is macOS-only, so glyph advances come from Helvetica's AFM width table (units per
 * 1000 em) for the ASCII range plus sensible fallbacks — except where a generated family table
 * (`fontwidths.ts`, measured by this machine's Chromium with the exact font string the preview
 * draws with) carries the face: main-process callers like the exporter's drawtext wrap have no
 * canvas, and those tables are what make them break lines at the same words as the preview for
 * non-Helvetica faces. Because the renderer measures with this same module, the auto-fit box and
 * the drawn text always agree; the estimate is only ever off by a few pixels against real
 * Helvetica/Arial metrics, which the slack in `naturalTextSize` absorbs.
 */
import { FontCase, TextStyle, TEXT_REFERENCE_CANVAS_HEIGHT } from './model'
import { FONT_WIDTHS } from './fontwidths'

/** CoreText's single-line height for a Helvetica-class face, as a multiple of the render size. */
const LINE_HEIGHT_FACTOR = 1.16

/** Four reference pixels absorb canvas → preview scale rounding (TextLayout.swift). */
const SHADOW_PADDING = 12

const SLACK = 4

/** Helvetica regular advances for code points 32…126, in units of 1/1000 em. */
const HELVETICA_UNITS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584
]

/** Helvetica-Bold runs ~5% wide for letters; used when `isBold` is set and no table carries the face. */
const BOLD_FACTOR = 1.05

/** Index into a generated family table: code points 32…126, then 160…255 (191 slots). */
function tableIndex(code: number): number {
  if (code >= 32 && code <= 126) return code - 32
  if (code >= 160 && code <= 255) return 95 + (code - 160)
  return -1
}

/** Advance in 1/1000 em — the Helvetica AFM table and the script fallbacks, bold scaled. */
function fallbackUnits(code: number): number {
  if (code >= 32 && code <= 126) return HELVETICA_UNITS[code - 32]
  if (code < 0x0250) return 556 // Latin-1 / Latin Extended ≈ average lower-case width
  if (
    (code >= 0x2e80 && code <= 0x9fff) || // CJK
    (code >= 0xac00 && code <= 0xd7af) || // Hangul
    (code >= 0x3000 && code <= 0x303f) || // CJK punctuation
    (code >= 0xff01 && code <= 0xff60) // fullwidth forms
  ) {
    return 1000
  }
  return 600
}

/**
 * Advance in 1/1000 em for one character in a style's face: the generated family table
 * when it carries the face and code point (bold included in the table itself), else the
 * Helvetica estimate — scaled by `BOLD_FACTOR` for bold, the pre-table behaviour.
 */
function advanceUnits(ch: string, fontName: string, bold: boolean): number {
  const code = ch.codePointAt(0) ?? 32
  const idx = tableIndex(code)
  const col = idx >= 0 ? FONT_WIDTHS[fontName]?.[bold ? 'b' : 'r'] : undefined
  if (col && idx < col.length) return col[idx]
  const base = fallbackUnits(code)
  return bold ? base * BOLD_FACTOR : base
}

function applyCase(style: TextStyle, text: string): string {
  if (style.fontCase === 'uppercase') return text.toUpperCase()
  if (style.fontCase === 'lowercase') return text.toLowerCase()
  return text
}

/** Strong right-to-left scripts: Hebrew, Arabic (+ presentation forms), Thaana, N'Ko… */
const RTL_STRONG = /[֐-׿؀-ۿ܀-ݏݐ-ݿࢠ-ࣿיִ-﷿ﹰ-﻿]/
/** Strong left-to-right scripts used as the tiebreaker: Latin, Greek, Cyrillic, CJK, Hangul. */
const LTR_STRONG = /[A-Za-zÀ-ɏͰ-ӿ԰-֏܀-๿ก-๛぀-ヿ㐀-䶿一-鿿가-힯]/

/**
 * Base direction of a line — the first strong character wins (the bidi rule): true when
 * the line reads right-to-left, so word-run animations mirror their x positions.
 */
function isRtlBase(line: string): boolean {
  for (const ch of line) {
    if (RTL_STRONG.test(ch)) return true
    if (LTR_STRONG.test(ch)) return false
  }
  return false
}

/** `TextStyle.scaledVisualStyle` — folds `fontScale` into the visual fields. */
function scaledVisualStyle(style: TextStyle): TextStyle {
  const s = style.fontScale
  if (s === 1) return style
  return {
    ...style,
    fontSize: style.fontSize * s,
    tracking: style.tracking * s,
    lineSpacing: style.lineSpacing * s,
    shadow: {
      ...style.shadow,
      offsetX: style.shadow.offsetX * s,
      offsetY: style.shadow.offsetY * s,
      blur: style.shadow.blur * s
    },
    border: { ...style.border, width: style.border.width * s },
    background: {
      ...style.background,
      paddingX: style.background.paddingX * s,
      paddingY: style.background.paddingY * s,
      cornerRadius: style.background.cornerRadius * s,
      offsetX: style.background.offsetX * s,
      offsetY: style.background.offsetY * s,
      outlineWidth: style.background.outlineWidth * s
    },
    fontScale: 1
  }
}

export interface MeasuredLine {
  text: string
  width: number
  /** Word runs with x offsets inside the line — used by caption/text animations. */
  words?: { text: string; x: number; width: number }[]
}

export interface TextMeasure {
  /** Wrapped lines, after `fontCase`. */
  lines: MeasuredLine[]
  /** Height of one line in canvas pixels. */
  lineHeight: number
  /** Extra pixels added between lines. */
  lineSpacing: number
  /** Kern added after each glyph. */
  kern: number
  /** Rendered font size in canvas pixels. */
  renderSize: number
  canvasScale: number
  /** Box the glyphs occupy before shadow/outline/background padding. */
  textWidth: number
  textHeight: number
}

/**
 * Optional real-metric line measurer: given the `kern`/`renderSize` the style resolves
 * to at this canvas height, return a closure measuring a line exactly as the target
 * renderer draws it. The renderer passes the canvas context of the very font `fillText`
 * will use, so faces the Helvetica-only AFM table doesn't carry (Arial Black…) wrap true
 * to their ink instead of reading ~20% narrow and overrunning the box. Returning null —
 * or omitting the factory — keeps the pure table: main-process callers and vitest have
 * no canvas.
 */
export type MeasureLineFactory = (info: { kern: number; renderSize: number }) => ((s: string) => number) | null

/** Word-wrapped measurement of `content` inside `maxWidth` canvas pixels. */
export function measureText(
  content: string,
  style: TextStyle,
  maxWidth: number,
  canvasHeight: number,
  makeLine?: MeasureLineFactory
): TextMeasure {
  const visualScale = style.fontScale
  const scaled = scaledVisualStyle(style)
  const display = applyCase(scaled, content)
  const measured = display.length ? display : ' '
  const canvasScale = canvasHeight / TEXT_REFERENCE_CANVAS_HEIGHT
  const renderSize = scaled.fontSize * canvasScale
  const fontSizeBase = Math.max(1, scaled.fontSize * scaled.fontScale)
  const kern = (scaled.tracking * renderSize) / fontSizeBase
  const afmLine = (text: string): number => {
    let w = 0
    for (const ch of text) w += (advanceUnits(ch, scaled.fontName, scaled.isBold) / 1000) * renderSize * scaled.widthScale
    return w + kern * [...text].length
  }
  const measureLine = (makeLine ? makeLine({ kern, renderSize }) : null) ?? afmLine

  const limit = maxWidth * visualScale
  const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : Number.MAX_VALUE
  const lines = wrap(measured, measureLine, safeLimit)

  const lineSpacing = (() => {
    const raw = (scaled.lineSpacing * renderSize) / fontSizeBase
    return Number.isFinite(raw) ? raw : 0
  })()
  const lineHeight = LINE_HEIGHT_FACTOR * renderSize * scaled.heightScale

  const lineWidths = lines.map(measureLine)
  const textWidth = lineWidths.reduce((a, b) => Math.max(a, b), 0)
  const textHeight = lines.length * lineHeight + Math.max(0, lines.length - 1) * lineSpacing

  // Word runs: each word's x offset accumulates its own advance plus one space, so
  // the positions agree with `measureLine` exactly — plus the kerning pair that
  // lands across the preceding space. The whole-line shaper (static draw, line
  // width) applies that pair kern; without it, centred/right-aligned words sit a
  // few px off the static line for faces that kern around spaces. The AFM table and
  // any other per-character measure are exactly additive, so their pair delta is 0
  // and main-process callers see no change.
  const spaceWidth = measureLine(' ')
  const withWords = lines.map((line, i) => {
    const runs = line.split(/\s+/).filter((w) => w.length > 0)
    let x = 0
    let prev: string | null = null
    const words = runs.map((w) => {
      const width = measureLine(w)
      if (prev !== null) x += measureLine(`${prev} ${w}`) - measureLine(prev) - spaceWidth - width
      const run = { text: w, x, width }
      x += width + spaceWidth
      prev = w
      return run
    })
    // Right-to-left base direction (the line's first strong character): `fillText` runs
    // the bidi algorithm for a whole line, but the animation path draws each word at its
    // own x — logical order would paint the first word leftmost, which is backwards for
    // Arabic/Hebrew. Mirror the runs inside the line box so both paths agree, keeping
    // the array in logical order (word timings index it).
    if (words.length > 1 && isRtlBase(line)) {
      const lineW = lineWidths[i]
      for (const w of words) w.x = Math.max(0, lineW - (w.x + w.width))
    }
    return { text: line, width: lineWidths[i], words }
  })

  return { lines: withWords, lineHeight, lineSpacing, kern, renderSize, canvasScale, textWidth, textHeight }
}

/** Greedy word wrap (CoreText `.byWordWrapping`): explicit `\n` break, over-long words split. */
function wrap(text: string, measure: (s: string) => number, maxWidth: number): string[] {
  const out: string[] = []
  const paragraphs = text.split('\n')
  for (let p = 0; p < paragraphs.length; p++) {
    const paragraph = paragraphs[p]
    if (!paragraph.length) {
      out.push('')
      continue
    }
    const words = paragraph.split(/\s+/).filter((w) => w.length > 0)
    let current = ''
    const flush = () => {
      if (current.length) out.push(current)
      current = ''
    }
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word
      if (!current || measure(candidate) <= maxWidth) {
        current = candidate
      } else {
        flush()
        current = word
      }
      // Over-long single word: hard-break to the measure limit.
      while (current.length > 1 && measure(current) > maxWidth) {
        let cut = current.length - 1
        while (cut > 1 && measure(current.slice(0, cut)) > maxWidth) cut--
        out.push(current.slice(0, cut))
        current = current.slice(cut)
      }
    }
    flush()
    // CoreText drops a trailing empty line unless measurement appends a zero-width glyph.
    if (p === paragraphs.length - 1 && text.endsWith('\n')) out.push('')
  }
  if (!out.length) out.push('')
  return out
}

/**
 * Natural bounding box of a rendered text clip in canvas pixels — `TextLayout.naturalSize`.
 * `maxWidth` is the wrap width in canvas pixels (callers pass `canvasWidth * 0.9`).
 */
export function naturalTextSize(
  content: string,
  style: TextStyle,
  maxWidth: number,
  canvasHeight: number,
  makeLine?: MeasureLineFactory
): { width: number; height: number } {
  const visualScale = style.fontScale
  const scaled = scaledVisualStyle(style)
  const m = measureText(content, style, maxWidth, canvasHeight, makeLine)
  const slack = Math.max(0, visualScale) * SLACK

  const shadowBlur = Math.max(0, scaled.shadow.blur)
  const shadowX = scaled.shadow.enabled
    ? Math.max(SHADOW_PADDING * visualScale, shadowBlur + Math.abs(scaled.shadow.offsetX)) * m.canvasScale * 2
    : 0
  const shadowY = scaled.shadow.enabled
    ? Math.max(SHADOW_PADDING * visualScale, shadowBlur + Math.abs(scaled.shadow.offsetY)) * m.canvasScale * 2
    : 0

  const fontSizeBase = Math.max(1, scaled.fontSize * scaled.fontScale)
  const borderPad = scaled.border.enabled
    ? Math.ceil((m.renderSize * Math.max(0, scaled.border.width)) / fontSizeBase) * 2
    : 0
  const backgroundPadX = scaled.background.enabled ? Math.max(0, scaled.background.paddingX) * m.canvasScale * 2 : 0
  const backgroundPadY = scaled.background.enabled ? Math.max(0, scaled.background.paddingY) * m.canvasScale * 2 : 0

  return {
    width: Math.max(1, Math.ceil(m.textWidth) + shadowX + borderPad + backgroundPadX + slack),
    height: Math.max(1, Math.ceil(m.textHeight) + shadowY + borderPad + backgroundPadY + slack)
  }
}

/** `FontCase.apply(to:)` for callers that need the display string alone. */
export function displayText(style: TextStyle, text: string): string {
  return applyCase(style, text)
}
