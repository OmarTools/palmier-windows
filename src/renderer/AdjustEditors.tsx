import { useEffect, useRef, useState } from 'react'

/**
 * The Adjust tab's interactive editors — `CurveEditorView` / `HueCurveEditorView` /
 * `ColorWheelPad` ported to the flat Inspector.
 *
 * Interaction model: this build has no live-apply pass (a gesture that tool-called per
 * pointermove would be one undo step per pixel), so every gesture drafts locally and
 * commits a single `apply_color` on release — the same draft-then-commit contract the
 * Inspector's text field and sliders keep. The canvas previews the draft live; the
 * preview frame updates on commit.
 */

export interface Pt {
  x: number
  y: number
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)
const round3 = (v: number): number => Math.round(v * 1000) / 1000

/** `GradeCurve.eval` — piecewise-linear, clamped flat outside the point range. */
function evalLinear(pts: Pt[], x: number): number {
  if (!pts.length) return x
  const p = [...pts].sort((a, b) => a.x - b.x)
  if (x <= p[0].x) return p[0].y
  if (x >= p[p.length - 1].x) return p[p.length - 1].y
  for (let i = 1; i < p.length; i++) {
    if (x <= p[i].x) {
      const a = p[i - 1]
      const b = p[i]
      const t = b.x - a.x === 0 ? 0 : (x - a.x) / (b.x - a.x)
      return a.y + (b.y - a.y) * t
    }
  }
  return x
}

const lerpPt = (a: Pt, b: Pt, x: number): number => {
  const t = b.x - a.x === 0 ? 0 : (x - a.x) / (b.x - a.x)
  return a.y + (b.y - a.y) * t
}

/** `HueCurves.eval` — cyclic piecewise-linear, wrapping across the 0/1 seam. */
function evalCyclic(pts: Pt[], x: number): number {
  if (!pts.length) return 0.5
  const p = [...pts].sort((a, b) => a.x - b.x)
  const first = p[0]
  const last = p[p.length - 1]
  if (x < first.x) return lerpPt({ x: last.x - 1, y: last.y }, first, x)
  for (let i = 1; i < p.length; i++) if (x <= p[i].x) return lerpPt(p[i - 1], p[i], x)
  return lerpPt(last, { x: first.x + 1, y: first.y }, x)
}

// ---------------------------------------------------------------------------
// Hue curve helpers — `colorProjection`'s targets back to the stored 10° bins
// ---------------------------------------------------------------------------

export type HueCurveKey = 'hueVsHue' | 'hueVsSat' | 'hueVsLum'

export interface HueTargetRow {
  targetHue: number
  hueShift?: number
  satScale?: number
  lumShift?: number
}

const HUE_BINS = 36

/**
 * Rebuilds the sampled hue map the renderer consumes: bin i sits at hue i / N (10° apart,
 * `colorProjection`'s bin grid), neutral until a target carrying this channel says otherwise.
 * Returned as a full point set so the editor's line draws exactly what `sampleHue` renders.
 */
export function hueCurvePoints(targets: HueTargetRow[] | undefined, channel: HueCurveKey): Pt[] {
  const bins = new Array<number>(HUE_BINS).fill(0.5)
  for (const t of targets ?? []) {
    if (typeof t.targetHue !== 'number' || !Number.isFinite(t.targetHue)) continue
    const idx = ((Math.round(t.targetHue / 10) % HUE_BINS) + HUE_BINS) % HUE_BINS
    const y =
      channel === 'hueVsHue'
        ? t.hueShift === undefined || !Number.isFinite(t.hueShift)
          ? undefined
          : 0.5 + t.hueShift / 60
        : channel === 'hueVsSat'
          ? t.satScale === undefined || !Number.isFinite(t.satScale)
            ? undefined
            : 0.5 + (t.satScale - 1) / 2
          : t.lumShift === undefined || !Number.isFinite(t.lumShift)
            ? undefined
            : 0.5 + t.lumShift
    if (y !== undefined) bins[idx] = clamp01(y)
  }
  return bins.map((y, i) => ({ x: i / HUE_BINS, y }))
}

// ---------------------------------------------------------------------------
// CurveEditorView + HueCurveEditorView — one gesture engine, two backdrops
// ---------------------------------------------------------------------------

export interface CurveEditorProps {
  /** `linear` = the tone curve (clamped, dashed identity diagonal); `cyclic` = hue (wraps). */
  mode: 'linear' | 'cyclic'
  /** Hue's spectrum backdrop (the tone editor draws on the plain ground). */
  spectrum?: boolean
  line: string
  dot: string
  /** Full curve, sorted by x — for hue this is every stored bin, not just the handles. */
  points: Pt[]
  /** Which points show a dot (hue hides neutral bins unless the channel is all-neutral). */
  handles?: (p: Pt) => boolean
  /** Hue's double-click neutralizes the bin instead of deleting it (bins are the storage). */
  neutralRemove?: boolean
  onCommit: (pts: Pt[]) => void
}

interface Drag {
  pts: Pt[]
  idx: number
  began: boolean
  sx: number
  sy: number
}

const HIT_RADIUS = 15 // `AppTheme.Curve.pointHitDiameter` (30) / 2
const POINT_RADIUS = 4.5 // `AppTheme.Curve.pointDiameter` (9) / 2
const ADD_SNAP = 0.014 // a click near a bin replaces it rather than stacking a second point

export function CurveEditor({
  mode,
  spectrum,
  line,
  dot,
  points,
  handles,
  neutralRemove,
  onCommit
}: CurveEditorProps): JSX.Element {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const cvRef = useRef<HTMLCanvasElement | null>(null)
  const [size, setSize] = useState({ w: 0, h: 180 })
  const [drag, setDrag] = useState<Drag | null>(null)
  const handlesRef = useRef(handles)
  handlesRef.current = handles

  const shown = drag?.pts ?? points

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = (): void => setSize({ w: el.clientWidth, h: el.clientHeight || 180 })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const cv = cvRef.current
    if (!cv || size.w < 2) return
    const dpr = Math.max(1, window.devicePixelRatio || 1)
    const w = Math.round(size.w * dpr)
    const h = Math.round(size.h * dpr)
    if (cv.width !== w) cv.width = w
    if (cv.height !== h) cv.height = h
    const ctx = cv.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const W = size.w
    const H = size.h
    ctx.clearRect(0, 0, W, H)

    // Quarter grid (tone: black · shadow · mid · highlight · white) / sixths (hue's hues).
    const cells = mode === 'linear' ? 4 : 6
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.055)'
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let i = 1; i < cells; i++) {
      const t = i / cells
      const gx = Math.round(t * W) + 0.5
      const gy = Math.round(t * H) + 0.5
      ctx.moveTo(gx, 0)
      ctx.lineTo(gx, H)
      ctx.moveTo(0, gy)
      ctx.lineTo(W, gy)
    }
    ctx.stroke()

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
    ctx.strokeRect(0.5, 0.5, W - 1, H - 1)

    // Reference: the identity diagonal (tone) / the neutral midline (hue).
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.30)'
    ctx.setLineDash([3, 3])
    ctx.beginPath()
    if (mode === 'linear') {
      ctx.moveTo(0, H)
      ctx.lineTo(W, 0)
    } else {
      ctx.moveTo(0, H / 2)
      ctx.lineTo(W, H / 2)
    }
    ctx.stroke()
    ctx.setLineDash([])

    const evalAt = mode === 'linear' ? evalLinear : evalCyclic
    ctx.strokeStyle = line
    ctx.lineWidth = 1.5
    ctx.lineJoin = 'round'
    ctx.beginPath()
    const steps = 160
    for (let i = 0; i <= steps; i++) {
      const x = i / steps
      const px = x * W
      const py = (1 - evalAt(shown, x)) * H
      if (i === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.stroke()

    ctx.fillStyle = dot
    const visible = handlesRef.current
    for (const p of shown) {
      if (visible && !visible(p)) continue
      ctx.beginPath()
      ctx.arc(p.x * W, (1 - p.y) * H, POINT_RADIUS, 0, Math.PI * 2)
      ctx.fill()
    }
  }, [size, shown, mode, line, dot, points])

  const toPx = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const r = cvRef.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const toValue = (px: { x: number; y: number }): Pt => ({
    x: clamp01(px.x / (size.w || 1)),
    y: clamp01(1 - px.y / (size.h || 1))
  })
  const hitIndex = (px: { x: number; y: number }, pts: Pt[]): number => {
    const visible = handlesRef.current
    let best = -1
    let bestD = HIT_RADIUS
    pts.forEach((p, i) => {
      if (visible && !visible(p)) return
      const d = Math.hypot(p.x * size.w - px.x, (1 - p.y) * size.h - px.y)
      if (d <= bestD) {
        bestD = d
        best = i
      }
    })
    return best
  }
  const insertPoint = (pts: Pt[], v: Pt): { pts: Pt[]; idx: number } => {
    const dup = pts.findIndex((p) => Math.abs(p.x - v.x) < ADD_SNAP)
    const next = pts.map((p) => ({ ...p }))
    if (dup >= 0) {
      next[dup].y = v.y
      return { pts: next, idx: dup }
    }
    next.push(v)
    next.sort((a, b) => a.x - b.x)
    return { pts: next, idx: next.findIndex((p) => p.x === v.x && p.y === v.y) }
  }
  const movedPoint = (pts: Pt[], idx: number, v: Pt): Pt[] => {
    const next = pts.map((p) => ({ ...p }))
    if (idx < 0 || idx >= next.length) return next
    next[idx].y = clamp01(v.y)
    if (idx !== 0 && idx !== next.length - 1) {
      // Interior points move on both axes; the first and last stay pinned (tone) — the
      // hue editor keeps the same rule so the seam edges hold.
      next[idx].x = Math.min(next[idx + 1].x - 0.001, Math.max(next[idx - 1].x + 0.001, v.x))
    }
    return next
  }

  return (
    <div className={`curve-wrap${spectrum ? ' spectrum' : ''}`} ref={wrapRef}>
      <canvas
        ref={cvRef}
        onPointerDown={(e) => {
          if (!size.w) return
          ;(e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId)
          const px = toPx(e)
          setDrag({ pts: points.map((p) => ({ ...p })), idx: hitIndex(px, points), began: false, sx: e.clientX, sy: e.clientY })
        }}
        onPointerMove={(e) => {
          if (!drag) return
          if (!drag.began) {
            if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 3) return
            let idx = drag.idx
            let pts = drag.pts
            if (idx < 0) {
              const added = insertPoint(pts, toValue(toPx(e)))
              pts = added.pts
              idx = added.idx
            }
            setDrag({ ...drag, pts, idx, began: true })
            return
          }
          setDrag({ ...drag, pts: movedPoint(drag.pts, drag.idx, toValue(toPx(e))) })
        }}
        onPointerUp={() => {
          if (drag?.began) onCommit([...drag.pts].sort((a, b) => a.x - b.x))
          setDrag(null)
        }}
        onPointerCancel={() => setDrag(null)}
        onDoubleClick={(e) => {
          const idx = hitIndex(toPx(e), points)
          if (idx < 0 || idx === 0 || idx === points.length - 1) return
          if (neutralRemove) {
            const next = points.map((p) => ({ ...p }))
            next[idx].y = 0.5
            onCommit(next)
          } else if (points.length > 2) {
            const next = points.filter((_, i) => i !== idx)
            onCommit(next)
          }
        }}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// ColorWheelPad — value-space (x, y) in the unit disk, y up
// ---------------------------------------------------------------------------

export interface WheelPadProps {
  x: number
  y: number
  onCommit: (x: number, y: number) => void
}

export function WheelPad({ x, y, onCommit }: WheelPadProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const [draft, setDraft] = useState<{ x: number; y: number } | null>(null)
  const active = useRef(false)
  const began = useRef(false)
  const down = useRef({ x: 0, y: 0 })

  const shown = draft ?? { x, y }

  const at = (clientX: number, clientY: number): { x: number; y: number } => {
    const el = ref.current
    if (!el) return { x: 0, y: 0 }
    const r = el.getBoundingClientRect()
    const rad = r.width / 2
    let vx = (clientX - (r.left + rad)) / rad
    let vy = ((r.top + rad) - clientY) / rad
    const mag = Math.hypot(vx, vy)
    if (mag > 1) {
      vx /= mag
      vy /= mag
    }
    return { x: vx, y: vy }
  }

  return (
    <div
      className="wheel-pad"
      ref={ref}
      onPointerDown={(e) => {
        ref.current?.setPointerCapture(e.pointerId)
        active.current = true
        began.current = false
        down.current = { x: e.clientX, y: e.clientY }
      }}
      onPointerMove={(e) => {
        if (!active.current) return
        if (!began.current) {
          if (Math.hypot(e.clientX - down.current.x, e.clientY - down.current.y) < 2) return
          began.current = true
        }
        setDraft(at(e.clientX, e.clientY))
      }}
      onPointerUp={() => {
        if (began.current && draft) onCommit(draft.x, draft.y)
        active.current = false
        began.current = false
        setDraft(null)
      }}
      onPointerCancel={() => {
        active.current = false
        began.current = false
        setDraft(null)
      }}
      onDoubleClick={() => onCommit(0, 0)}
    >
      <span
        className="wheel-puck"
        style={{ left: `${(0.5 + shown.x * 0.5) * 100}%`, top: `${(0.5 - shown.y * 0.5) * 100}%` }}
      />
    </div>
  )
}
