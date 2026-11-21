/**
 * Text raster — port of `TextFrameRenderer` on top of the shared `textmetrics`.
 *
 * A text clip is measured at `canvasWidth * 0.9`, laid out inside its natural box and
 * drawn into a canvas of that size. The compositor places the box at the clip's
 * transform rect, applies rotation, and handles the fill modes
 * (`color` / `footage` / `inverted`).
 */
import type { AnimPair, Clip, TextAnimation, TextAnimationPreset, TextStyle, WordTiming } from '@shared/model'
import { defaultTextStyle } from '@shared/model'
import { measureText, naturalTextSize, type MeasureLineFactory, type TextMeasure } from '@shared/textmetrics'

export interface TextRaster {
  canvas: HTMLCanvasElement
  w: number
  h: number
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

const rgba = (c: { r: number; g: number; b: number; a: number }): string =>
  `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${Math.max(0, Math.min(1, c.a))})`

function samplePair(track: { keyframes: { frame: number; value: AnimPair; interpolationOut: string }[] }, rel: number): AnimPair {
  const kfs = track.keyframes
  if (!kfs.length) return { a: 0, b: 0 }
  if (kfs.length === 1) return kfs[0].value
  if (rel <= kfs[0].frame) return kfs[0].value
  const last = kfs[kfs.length - 1]
  if (rel >= last.frame) return last.value
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]
    const b = kfs[i + 1]
    if (rel >= a.frame && rel <= b.frame) {
      const span = b.frame - a.frame
      const t = span <= 0 ? 0 : (rel - a.frame) / span
      const eased = a.interpolationOut === 'smooth' ? t * t * (3 - 2 * t) : a.interpolationOut === 'hold' ? 0 : t
      return { a: a.value.a + (b.value.a - a.value.a) * eased, b: a.value.b + (b.value.b - a.value.b) * eased }
    }
  }
  return last.value
}

/** `Clip.textStyleAt` — folds the size keyframes into `fontScale`. */
export function textStyleAt(clip: Clip, style: TextStyle, rel: number): TextStyle {
  const track = clip.scaleTrack
  if (!track?.keyframes?.length) return style
  const base = style.fontScale
  if (!Number.isFinite(base) || base <= 0 || !(clip.transform.width > 0) || !(clip.transform.height > 0)) return style
  const size = samplePair(track, rel)
  const widthRatio = size.a / clip.transform.width
  const heightRatio = size.b / clip.transform.height
  if (!(widthRatio > 0) || !(heightRatio > 0)) return style
  if (!Number.isFinite(widthRatio) || !Number.isFinite(heightRatio)) return style
  return { ...style, fontScale: base * Math.min(widthRatio, heightRatio) }
}

/**
 * Per-word draw state. `scale`/`rotate` are the port's extended presets' transforms
 * (absent = identity, so the original presets' pixel output is untouched).
 */
interface WordState {
  alpha: number
  dy: number
  highlight: number
  scale?: number
  rotate?: number
}

/**
 * Worst-case transform envelope per preset — the raster must hold *every* frame of
 * the animation loop, not just the settled one, so these caps are static constants:
 * a frame-conditional canvas would pulse the preview's zoom on each loop. Undefined
 * presets need no envelope beyond the plain box (identity scale, no rotation, no
 * travel), which keeps the original presets' raster geometry exactly as it was.
 */
const PRESET_FIT: Partial<Record<TextAnimationPreset, { scale?: number; rotate?: number; dy?: number }>> = {
  popIn: { dy: 0.5 },
  slideUp: { dy: 1 },
  wordSlide: { dy: 0.6 },
  fadeIn: { dy: 0.3 },
  zoomIn: { scale: 1.05 },
  wordFade: {},
  wordRise: { dy: 0.8 },
  wordPop: { scale: 1.12 },
  wordBounce: { dy: 0.9 },
  wordWave: { dy: 0.25 },
  wordSpin: { rotate: 90 }
}

function wordStates(
  animation: TextAnimation | undefined,
  wordCount: number,
  rel: number,
  wordTimings: WordTiming[] | undefined,
  clipStart: number
): WordState[] | null {
  if (!animation || animation.preset === 'none') return null
  const per = Math.max(1, animation.perWordFrames || 6)
  const out: WordState[] = []
  for (let i = 0; i < wordCount; i++) {
    const timing = wordTimings?.[i]
    const start = timing ? timing.startFrame - clipStart : i * per
    const end = timing ? timing.endFrame - clipStart : (i + 1) * per
    switch (animation.preset) {
      case 'typewriter': {
        out.push(Math.floor(rel / per) >= i ? { alpha: 1, dy: 0, highlight: 0 } : { alpha: 0, dy: 0, highlight: 0 })
        break
      }
      case 'popIn': {
        const t = clamp01((rel - start) / Math.max(1, per * 0.8))
        const e = t * t * (3 - 2 * t)
        out.push({ alpha: e, dy: (1 - e) * 0.5, highlight: 0 })
        break
      }
      case 'slideUp': {
        const t = clamp01((rel - start) / Math.max(1, per))
        const e = t * t * (3 - 2 * t)
        out.push({ alpha: e, dy: (1 - e), highlight: 0 })
        break
      }
      case 'wordReveal': {
        const t = clamp01((rel - start) / Math.max(1, per))
        out.push({ alpha: t * t * (3 - 2 * t), dy: 0, highlight: 0 })
        break
      }
      case 'wordSlide': {
        const t = clamp01((rel - start) / Math.max(1, per))
        const e = t * t * (3 - 2 * t)
        out.push({ alpha: e, dy: (1 - e) * 0.6, highlight: 0 })
        break
      }
      case 'highlightPop':
      case 'highlightBlock': {
        const active = rel >= start && rel < end
        const fade = animation.preset === 'highlightPop'
          ? clamp01((rel - start) / Math.max(1, per)) * (active ? 1 : 0.3)
          : active ? 1 : 0
        out.push({ alpha: rel >= start ? 1 : 0, dy: 0, highlight: fade })
        break
      }
      // The port's eight additions — same state vocabulary (alpha/dy/highlight plus
      // the scale/rotate transforms), same timing scaffold (start = i * per without
      // word timings), so they compose with highlighting and word timings exactly
      // like the presets above do.
      case 'fadeIn': {
        const t = clamp01((rel - start) / Math.max(1, per * 2))
        const e = t * t * (3 - 2 * t)
        out.push({ alpha: e, dy: (1 - e) * 0.3, highlight: 0 })
        break
      }
      case 'zoomIn': {
        const t = clamp01((rel - start) / Math.max(1, per * 1.5))
        const e = t * t * (3 - 2 * t)
        out.push({ alpha: e, dy: 0, highlight: 0, scale: 0.55 + 0.45 * e })
        break
      }
      case 'wordFade': {
        const t = clamp01((rel - start) / Math.max(1, per * 0.8))
        out.push({ alpha: t, dy: 0, highlight: 0 })
        break
      }
      case 'wordPop': {
        // Back-ease out: scales 0.2 → 1 with a ~8% overshoot at t ≈ 0.7.
        const t = clamp01((rel - start) / Math.max(1, per * 0.8))
        const c1 = 1.70158
        const c3 = c1 + 1
        const e = 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2)
        out.push({ alpha: Math.min(1, t * 2.5), dy: 0, highlight: 0, scale: 0.2 + 0.8 * e })
        break
      }
      case 'wordRise': {
        const t = clamp01((rel - start) / Math.max(1, per * 0.9))
        const e = 1 - Math.pow(1 - t, 3) // ease-out cubic
        out.push({ alpha: t, dy: (1 - e) * 0.8, highlight: 0 })
        break
      }
      case 'wordBounce': {
        // Elastic out — dips below the baseline, overshoots up, settles at 0.
        const t = clamp01((rel - start) / Math.max(1, per * 1.4))
        const e = t <= 0
          ? 0
          : t >= 1
            ? 1
            : Math.pow(2, -10 * t) * Math.sin(((t * 10 - 0.75) * Math.PI * 2) / 3) + 1
        out.push({ alpha: Math.min(1, t * 3), dy: (1 - e) * 0.9, highlight: 0 })
        break
      }
      case 'wordWave': {
        // Continuous ripple keyed to the frame, not an entrance — loops forever.
        out.push({ alpha: 1, dy: Math.sin(rel / 6 - i * 1.1) * 0.25, highlight: 0 })
        break
      }
      case 'wordSpin': {
        // Quarter-turn unwind: the −90° start coincides with alpha ≈ 0, so the
        // transiently vertical word is invisible (the 90° fit envelope below keeps
        // what little shows during the ramp inside the raster).
        const t = clamp01((rel - start) / Math.max(1, per * 1.2))
        const e = 1 - Math.pow(1 - t, 3)
        out.push({ alpha: Math.min(1, t * 2.5), dy: 0, highlight: 0, rotate: (1 - e) * -90 })
        break
      }
      default:
        out.push({ alpha: 1, dy: 0, highlight: 0 })
    }
  }
  return out
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

export interface RasterOptions {
  /** White stencil (glyph shape used by the `footage` fill). */
  stencil?: boolean
  /** Strip border/shadow/background and force white (used by `inverted`). */
  flat?: boolean
  /** Frame offset within the clip, used to sample the animation. */
  relFrame: number
}

function drawRun(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  dy: number,
  fitted: TextStyle,
  opts: RasterOptions,
  lineStroke: number,
  shadowX: number,
  shadowY: number,
  shadowBlur: number,
  alpha: number
): void {
  if (!text) return
  ctx.save()
  ctx.globalAlpha = alpha
  if (!opts.flat && !opts.stencil && fitted.shadow.enabled) {
    ctx.shadowColor = rgba(fitted.shadow.color)
    ctx.shadowBlur = shadowBlur
    ctx.shadowOffsetX = shadowX
    ctx.shadowOffsetY = shadowY
  }
  if (lineStroke > 0 && !opts.stencil) {
    ctx.lineJoin = 'round'
    ctx.lineWidth = lineStroke
    ctx.strokeStyle = rgba(opts.flat ? { r: 1, g: 1, b: 1, a: 1 } : fitted.border.color)
    ctx.strokeText(text, x, dy)
  }
  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0
  ctx.fillStyle = rgba(opts.stencil || opts.flat ? { r: 1, g: 1, b: 1, a: 1 } : fitted.color)
  ctx.fillText(text, x, dy)
  ctx.restore()
}

/**
 * Where `fillText` must place a word run so it lands on the run's slice of its line.
 * Runs accumulate line-locally — `run.x` is the word's left edge from the line's own
 * origin — but `fillText` positions by the style's alignment edge *inside the global
 * box*: centering each word on `x` for center align, ending it at `x` for right. Two
 * corrections are needed: the alignment offset must use **this line's** width (not
 * the box's `textWidth` — otherwise every line narrower than the widest one draws
 * left-aligned while the static whole-line draw centers it), and the run's own width
 * must be accounted for so the word spans `[origin + run.x, origin + run.x + w]`
 * instead of shifting each word left by half its own width (wide-then-narrow words
 * opened a spurious gap and slid the first word out of the frame; narrow-then-wide
 * overlapped — the "animations add/remove spaces" bug). Shared by the draw pass and
 * `fitCanvasToInk`, so the raster grows to contain exactly what is drawn.
 */
function runAnchor(run: { x: number; width: number }, lineWidth: number, align: string): number {
  if (align === 'left') return run.x
  if (align === 'right') return run.x + run.width - lineWidth
  return run.x + run.width / 2 - lineWidth / 2
}

// ---------------------------------------------------------------------------
// Real-ink fit
// ---------------------------------------------------------------------------

/**
 * The raster must contain everything the draw pass puts on it. `TextLayout` gets that
 * for free — CoreText measures the real face, so its glyphs always land inside the box —
 * while this port lays the box out from the AFM estimate: a few-percent underestimate
 * (bold vs. the regular table, non-Helvetica faces, non-Latin scripts) is invisible in
 * padding at small sizes but outgrows `naturalTextSize`'s flat 4px slack at large ones
 * and clips both sides of the canvas. So after estimating the box, we measure the *real*
 * ink the same font will produce (`measureText().actualBoundingBox*`, the drawn extent
 * rather than the advance — italic overhang included) and grow the canvas until every
 * run fits. The compositor stretches the whole raster into the transform rect, so a
 * wider raster only scales slightly — it never moves layout, it only stops the clip.
 *
 * The shared measuring context keeps one canvas alive: rasters are rebuilt every frame,
 * and `measureText` is microseconds against a per-frame allocation.
 */
let inkCtx: CanvasRenderingContext2D | null = null

function inkContext(font: string, kern: number): CanvasRenderingContext2D | null {
  if (!inkCtx) {
    const c = document.createElement('canvas')
    c.width = 1
    c.height = 1
    inkCtx = c.getContext('2d')
  }
  const ctx = inkCtx
  if (!ctx) return null
  ctx.font = font
  ctx.letterSpacing = kern ? `${kern}px` : '0px'
  // Measure with `left` only: the ink box is then unambiguously origin-relative, and
  // the alignment offset (which `fillText` applies by *advance* width) is added below.
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  return ctx
}

/** The CSS font string `fillText` will use — shared by drawing and real-metric measuring. */
function fontString(style: TextStyle, px: number): string {
  const weight = style.isBold ? 'bold ' : ''
  const italic = style.isItalic ? 'italic ' : ''
  return `${italic}${weight}${px}px "${style.fontName}", Helvetica, Arial, "Segoe UI", Tahoma, sans-serif`
}

/**
 * `MeasureLineFactory` over the browser's own advances: measures a line with the exact
 * font `fillText` draws (letter-spacing included) and applies the style's horizontal
 * scale the way the AFM formula does (advance × widthScale, kerning untouched), so the
 * wrap, the word-run positions and the drawn ink agree for every face — not just the
 * Helvetica table. Without it, "Captions will look like this" in Arial Black measures
 * 967px (AFM) and draws 1235px (real): the wrap says it fits, the glyphs overrun the
 * 0.9 box, and the 1:1 caption preview paints them out past the frame edge.
 */
export function realLine(style: TextStyle): MeasureLineFactory {
  return ({ kern, renderSize }) => {
    const ctx = inkContext(fontString(style, renderSize), kern)
    if (!ctx) return null
    const scaleX = style.widthScale || 1
    if (scaleX === 1) return (s) => ctx.measureText(s).width
    return (s) => {
      const n = [...s].length
      return (ctx.measureText(s).width - kern * n) * scaleX + kern * n
    }
  }
}

/**
 * Ink span of `text` drawn at `x` with the style's `align`, in canvas px around the
 * line's y. `actualBoundingBox*` is the drawn extent — italic overhang and shaped
 * script included — not the advance, which is exactly what the clip needs.
 */
function inkSpan(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  align: string
): { l: number; r: number; t: number; b: number } {
  const m = ctx.measureText(text)
  const adv = m.width
  const left = Number.isFinite(m.actualBoundingBoxLeft) ? m.actualBoundingBoxLeft : 0
  const right = Number.isFinite(m.actualBoundingBoxRight) ? m.actualBoundingBoxRight : adv
  const off = align === 'center' ? -adv / 2 : align === 'right' ? -adv : 0
  const asc = Number.isFinite(m.actualBoundingBoxAscent) ? m.actualBoundingBoxAscent : 0
  const desc = Number.isFinite(m.actualBoundingBoxDescent) ? m.actualBoundingBoxDescent : 0
  return { l: x + off - left, r: x + off + Math.max(right, adv), t: asc, b: desc }
}

/**
 * Grow `width`/`height` (starting from the estimated natural box) until every ink run,
 * the background plate and the decoration margins fit. Growth is symmetric — the box
 * stays centered exactly as `boxLeft`/`boxTop` derive it — and returns the final canvas
 * size only; callers size the canvas before drawing, and every draw coordinate derives
 * from `canvas.width`/`height` afterwards, so one pass stays consistent.
 */
function fitCanvasToInk(args: {
  m: TextMeasure
  natural: { width: number; height: number }
  font: string
  align: string
  scaleX: number
  scaleY: number
  /** Extra horizontal/vertical margin per side: outline stroke, blur, highlight plates. */
  marginX: number
  marginY: number
  /** Word runs are drawn from `runAnchor` positions; include them when animations are on. */
  words: boolean
  /** Animation transform envelope (worst case over the loop) the word runs must fit inside. */
  env?: { scale?: number; rotate?: number; dy?: number }
  /** Background plate (drawn unscaled off the box), when present. */
  bg?: { padX: number; padY: number; offX: number; offY: number }
}): { width: number; height: number } {
  const { m, natural } = args
  const ctx = inkContext(args.font, m.kern)
  let W = Math.max(1, Math.ceil(natural.width))
  let H = Math.max(1, Math.ceil(natural.height))
  if (!ctx) return { width: W, height: H }

  for (let iter = 0; iter < 6; iter++) {
    const boxLeft = (W - m.textWidth) / 2
    const boxTop = (H - m.textHeight) / 2
    const anchorOff = args.align === 'left' ? 0 : args.align === 'right' ? m.textWidth : m.textWidth / 2
    const anchorX = boxLeft + anchorOff
    let minX = 0
    let maxX = W
    let minY = 0
    let maxY = H
    let violated = false

    const put = (x0: number, x1: number, y0: number, y1: number): void => {
      const l = x0 - args.marginX
      const r = x1 + args.marginX
      const t = y0 - args.marginY
      const b = y1 + args.marginY
      if (l < minX) minX = l
      if (r > maxX) maxX = r
      if (t < minY) minY = t
      if (b > maxY) maxY = b
      if (l < 0.5 || t < 0.5 || r > W - 0.5 || b > H - 0.5) violated = true
    }

    for (let li = 0; li < m.lines.length; li++) {
      const line = m.lines[li]
      const lineY = boxTop + li * (m.lineHeight + m.lineSpacing) + m.lineHeight / 2
      // Vertical half-extent: the line box is the CoreText-derived default; the
      // measured ink wins when a face/script is taller than the 1.16 factor.
      const runs = args.words ? (line.words ?? []) : null
      if (runs) {
        // Per-word animation path: each run is fillText'ed at `runAnchor(...)` inside
        // the ctx.scale(scaleX, scaleY) frame, so the anchor is divided back out of
        // the scale before measuring — exactly what the draw pass does — and the
        // preset's worst-case transform envelope (travel, pop scale, spin) is added
        // so no frame of the loop clips at the raster edge.
        const px = (v: number): number => v / args.scaleX
        const env = args.env ?? {}
        const dyEnv = (env.dy ?? 0) * m.lineHeight
        const sc = env.scale ?? 1
        const rot = Math.abs(env.rotate ?? 0) * (Math.PI / 180)
        const rotC = Math.cos(rot)
        const rotS = Math.sin(rot)
        for (const run of runs) {
          const span = inkSpan(ctx, run.text, px(runAnchor(run, line.width, args.align)), args.align)
          const cx = anchorX + ((span.l + span.r) / 2) * args.scaleX
          let hw = ((span.r - span.l) / 2) * args.scaleX
          let hh = Math.max(m.lineHeight / 2, span.t * args.scaleY, span.b * args.scaleY)
          if (sc !== 1) {
            hw *= sc
            hh *= sc
          }
          if (rot > 0) {
            const rw = hw * rotC + hh * rotS
            const rh = hw * rotS + hh * rotC
            hw = rw
            hh = rh
          }
          put(cx - hw, cx + hw, lineY - dyEnv - hh, lineY + dyEnv + hh)
        }
      } else {
        const span = inkSpan(ctx, line.text, 0, args.align)
        const half = Math.max(m.lineHeight / 2, span.t * args.scaleY, span.b * args.scaleY)
        put(
          anchorX + span.l * args.scaleX,
          anchorX + span.r * args.scaleX,
          lineY - half,
          lineY + half
        )
      }
    }

    if (args.bg) {
      const bx = boxLeft - args.bg.padX + args.bg.offX
      const by = boxTop - args.bg.padY + args.bg.offY
      put(bx, bx + m.textWidth + args.bg.padX * 2, by, by + m.textHeight + args.bg.padY * 2)
    }

    if (!violated) break
    const growX = Math.max(0, maxX - W, -minX + 0.5)
    const growY = Math.max(0, maxY - H, -minY + 0.5)
    if (growX <= 0 && growY <= 0) break
    W = Math.ceil(W + 2 * Math.max(growX, 0.5))
    H = Math.ceil(H + 2 * Math.max(growY, 0.5))
  }

  return { width: W, height: H }
}

/** Draws the clip's text into an off-screen canvas sized to its natural box. */
export function rasterizeText(clip: Clip, canvasW: number, canvasH: number, opts: RasterOptions): TextRaster | null {
  const rawStyle = clip.textStyle ?? defaultTextStyle()
  const style: TextStyle = opts.flat
    ? {
        ...rawStyle,
        color: { r: 1, g: 1, b: 1, a: 1 },
        border: { ...rawStyle.border, enabled: false },
        shadow: { ...rawStyle.shadow, enabled: false },
        background: { ...rawStyle.background, enabled: false, color: { ...rawStyle.background.color, a: 0 } }
      }
    : rawStyle
  const fitted = textStyleAt(clip, style, opts.relFrame)
  const content = clip.textContent ?? ''
  if (!content.length) return null

  const maxWidth = canvasW * 0.9
  const real = realLine(fitted)
  const natural = naturalTextSize(content, fitted, maxWidth, canvasH, real)
  const m: TextMeasure = measureText(content, fitted, maxWidth, canvasH, real)

  const font = fontString(fitted, m.renderSize)
  const fontSizeBase = Math.max(1, fitted.fontSize)
  const lineStroke = fitted.border.enabled ? (m.renderSize * Math.max(0, fitted.border.width)) / fontSizeBase : 0
  const scaleX = fitted.widthScale || 1
  const scaleY = fitted.heightScale || 1
  const align = fitted.alignment
  const canvasScale = m.canvasScale
  const bgEnabled = !opts.stencil && !opts.flat && fitted.background.enabled
  const bgPadX = bgEnabled ? Math.max(0, fitted.background.paddingX) * canvasScale : 0
  const bgPadY = bgEnabled ? Math.max(0, fitted.background.paddingY) * canvasScale : 0

  const flatWords: { text: string }[] = []
  for (const line of m.lines) for (const w of line.words ?? []) flatWords.push(w)
  const states = wordStates(clip.textAnimation, flatWords.length, opts.relFrame, clip.wordTimings, clip.startFrame)

  // `TextFrameRenderer.rasterBounds`' shadow term: the drawn shadow is the glyph shape
  // (stroke included) offset and blurred, so the raster grows by |offset| + blur per
  // side — here x1.5 on the blur because Chromium's gaussian tail keeps painting past
  // the ~1× blur mark that CoreGraphics clips at.
  const shadowOn = fitted.shadow.enabled && !opts.flat && !opts.stencil
  const shadowPad = shadowOn ? Math.max(0, fitted.shadow.blur) * canvasScale * 1.5 : 0
  const shadowPadX = shadowOn ? Math.abs(fitted.shadow.offsetX) * canvasScale + shadowPad : 0
  const shadowPadY = shadowOn ? Math.abs(fitted.shadow.offsetY) * canvasScale + shadowPad : 0

  // Estimated box → real-ink box: grow until the drawn glyphs (and the plates drawn
  // over them) fit, so a large font whose face runs wider than the AFM table cannot
  // clip at the canvas edges anymore.
  const fit = fitCanvasToInk({
    m,
    natural,
    font,
    align,
    scaleX,
    scaleY,
    words: states !== null,
    marginX:
      1 +
      shadowPadX +
      (lineStroke > 0 ? lineStroke * 0.75 : 0) +
      (fitted.blur > 0 && !opts.flat ? fitted.blur * canvasScale * 1.5 : 0) +
      (states !== null && clip.textAnimation?.highlight ? m.renderSize * 0.1 : 0) +
      (bgEnabled && fitted.background.outlineWidth > 0
        ? (fitted.background.outlineWidth * canvasScale) / 2
        : 0),
    marginY:
      1 +
      shadowPadY +
      (lineStroke > 0 ? lineStroke * 0.75 : 0) +
      (fitted.blur > 0 && !opts.flat ? fitted.blur * canvasScale * 1.5 : 0) +
      (bgEnabled && fitted.background.outlineWidth > 0
        ? (fitted.background.outlineWidth * canvasScale) / 2
        : 0),
    ...(states !== null && clip.textAnimation ? { env: PRESET_FIT[clip.textAnimation.preset] } : {}),
    ...(bgEnabled
      ? {
          bg: {
            padX: bgPadX,
            padY: bgPadY,
            offX: fitted.background.offsetX * canvasScale,
            offY: fitted.background.offsetY * canvasScale
          }
        }
      : {})
  })

  const canvas = document.createElement('canvas')
  canvas.width = fit.width
  canvas.height = fit.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null

  const boxLeft = (canvas.width - m.textWidth) / 2
  const boxTop = (canvas.height - m.textHeight) / 2

  ctx.textAlign = align
  ctx.textBaseline = 'middle'
  ctx.font = font
  ctx.letterSpacing = m.kern ? `${m.kern}px` : '0px'

  const anchorX = boxLeft + (align === 'left' ? 0 : align === 'right' ? m.textWidth : m.textWidth / 2)

  const shadowBlur = fitted.shadow.enabled ? Math.max(0, fitted.shadow.blur) * canvasScale : 0
  const shadowX = fitted.shadow.enabled ? fitted.shadow.offsetX * canvasScale : 0
  const shadowY = fitted.shadow.enabled ? fitted.shadow.offsetY * canvasScale : 0

  if (bgEnabled && fitted.background.color.a > 0) {
    ctx.save()
    ctx.fillStyle = rgba(fitted.background.color)
    const bx = boxLeft - bgPadX + fitted.background.offsetX * canvasScale
    const by = boxTop - bgPadY + fitted.background.offsetY * canvasScale
    roundRect(ctx, bx, by, m.textWidth + bgPadX * 2, m.textHeight + bgPadY * 2, fitted.background.cornerRadius * canvasScale)
    ctx.fill()
    if (fitted.background.outlineWidth > 0 && fitted.background.outlineColor.a > 0) {
      ctx.lineWidth = fitted.background.outlineWidth * canvasScale
      ctx.strokeStyle = rgba(fitted.background.outlineColor)
      ctx.stroke()
    }
    ctx.restore()
  }

  if (fitted.blur > 0 && !opts.flat) {
    ctx.filter = `blur(${Math.max(0.1, (fitted.blur * canvasScale) / 2)}px)`
  }

  const highlight = clip.textAnimation?.highlight
  let wordIndex = 0
  for (let li = 0; li < m.lines.length; li++) {
    const line = m.lines[li]
    const lineTop = boxTop + li * (m.lineHeight + m.lineSpacing)
    const lineY = lineTop + m.lineHeight / 2
    ctx.save()
    ctx.translate(anchorX, lineY)
    ctx.scale(scaleX, scaleY)

    if (!states) {
      drawRun(ctx, line.text, 0, 0, fitted, opts, lineStroke, shadowX, shadowY, shadowBlur, 1)
    } else {
      // Positions come out of `measureText` already multiplied by the style's
      // width/height scale (the static line box is screen-sized), and this frame is
      // scaled by the same factors to stretch the glyphs — so every *position* fed
      // to fillText is divided back out (px/py) or it would land scaled twice.
      const px = (v: number): number => v / scaleX
      const py = (v: number): number => v / scaleY
      for (const run of line.words ?? []) {
        const state = states[wordIndex] ?? { alpha: 1, dy: 0, highlight: 0 }
        const x = px(runAnchor(run, line.width, align))
        const y = py(state.dy * m.lineHeight)
        if (state.highlight > 0 && highlight && highlight.a > 0) {
          ctx.save()
          ctx.globalAlpha = state.highlight
          ctx.fillStyle = rgba(highlight)
          roundRect(
            ctx,
            x - px(m.renderSize * 0.1),
            py(-m.lineHeight / 2),
            px(run.width + m.renderSize * 0.2),
            py(m.lineHeight),
            py(m.lineHeight * 0.25)
          )
          ctx.fill()
          ctx.restore()
        }
        if (state.alpha > 0) {
          const s = state.scale ?? 1
          const r = state.rotate ?? 0
          if (s === 1 && r === 0) {
            drawRun(ctx, run.text, x, y, fitted, opts, lineStroke, shadowX, shadowY, shadowBlur, state.alpha)
          } else {
            // Transform around the word's own centre — `x` is the fillText anchor,
            // which sits at the word's centre only for centre alignment.
            const cx = align === 'left' ? x + px(run.width) / 2 : align === 'right' ? x - px(run.width) / 2 : x
            ctx.save()
            ctx.translate(cx, y)
            ctx.scale(s, s)
            if (r !== 0) ctx.rotate((r * Math.PI) / 180)
            drawRun(ctx, run.text, x - cx, 0, fitted, opts, lineStroke, shadowX, shadowY, shadowBlur, state.alpha)
            ctx.restore()
          }
        }
        wordIndex++
      }
    }
    ctx.restore()
  }
  ctx.filter = 'none'

  if (fitted.isUnderlined || fitted.isStruckThrough || fitted.isOverlined) {
    ctx.save()
    ctx.strokeStyle = rgba(opts.stencil || opts.flat ? { r: 1, g: 1, b: 1, a: 1 } : fitted.color)
    ctx.lineWidth = Math.max(1, m.renderSize * 0.04)
    const y0 = boxTop + m.lineHeight / 2
    const bottom = boxTop + m.textHeight
    if (fitted.isUnderlined) {
      ctx.beginPath(); ctx.moveTo(boxLeft, bottom); ctx.lineTo(boxLeft + m.textWidth, bottom); ctx.stroke()
    }
    if (fitted.isStruckThrough) {
      ctx.beginPath(); ctx.moveTo(boxLeft, y0); ctx.lineTo(boxLeft + m.textWidth, y0); ctx.stroke()
    }
    if (fitted.isOverlined) {
      ctx.beginPath(); ctx.moveTo(boxLeft, boxTop); ctx.lineTo(boxLeft + m.textWidth, boxTop); ctx.stroke()
    }
    ctx.restore()
  }

  return { canvas, w: canvas.width, h: canvas.height }
}

// ---------------------------------------------------------------------------
// Probe hook — the caption-crop verification harness
// ---------------------------------------------------------------------------

/**
 * Verification hook for the real-ink fit: `rasterize` runs exactly the path the
 * compositor runs, and `inkScan` reports the ink bounding box as distances from each
 * canvas edge — 0 (or negative) on any side means glyphs touch the edge, i.e. they
 * would crop. `measure`/`natural` expose the shared AFM estimate for comparison, and
 * `naturalReal` the box `rasterize` actually lays out from (real font advances), so a
 * raster-vs-natural cross-check compares like with like. Guarded on `window` so
 * importing this module under vitest stays side-effect free.
 */
if (typeof window !== 'undefined') {
  ;(
    window as unknown as {
      __palmierText?: {
        rasterize: typeof rasterizeText
        measure: typeof measureText
        natural: typeof naturalTextSize
        naturalReal: (content: string, style: TextStyle, maxWidth: number, canvasHeight: number) => { width: number; height: number }
        inkScan: (r: TextRaster) => {
          left: number
          top: number
          right: number
          bottom: number
          w: number
          h: number
          hitsEdge: boolean
        }
      }
    }
  ).__palmierText = {
    rasterize: rasterizeText,
    measure: measureText,
    natural: naturalTextSize,
    naturalReal: (content, style, maxWidth, canvasHeight) =>
      naturalTextSize(content, style, maxWidth, canvasHeight, realLine(style)),
    inkScan(r) {
      const ctx = r.canvas.getContext('2d')
      if (!ctx) return { left: 0, top: 0, right: 0, bottom: 0, w: r.w, h: r.h, hitsEdge: true }
      const { data } = ctx.getImageData(0, 0, r.w, r.h)
      let minX = r.w
      let minY = r.h
      let maxX = -1
      let maxY = -1
      for (let y = 0; y < r.h; y++) {
        const row = y * r.w
        for (let x = 0; x < r.w; x++) {
          if (data[(row + x) * 4 + 3] !== 0) {
            if (x < minX) minX = x
            if (x > maxX) maxX = x
            if (y < minY) minY = y
            if (y > maxY) maxY = y
          }
        }
      }
      if (maxX < 0) return { left: r.w, top: r.h, right: r.w, bottom: r.h, w: r.w, h: r.h, hitsEdge: false }
      return {
        left: minX,
        top: minY,
        right: r.w - 1 - maxX,
        bottom: r.h - 1 - maxY,
        w: r.w,
        h: r.h,
        hitsEdge: minX <= 0 || minY <= 0 || maxX >= r.w - 1 || maxY >= r.h - 1
      }
    }
  }
}
