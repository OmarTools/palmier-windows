/**
 * Canvas viewing overlays — the port of `CanvasViewingOverlay.swift`.
 *
 * The original keeps this as an `@State CanvasOverlaySelection` in
 * `PreviewContainerView`: an optional N×N grid, a set of safe-zone guides
 * (Action Safe 3.5 %, Title Safe 5 %, Center cross), and an optional format
 * reference that dims everything outside a target aspect (Scope 2.39:1,
 * Wide 1.85:1, Square 1:1, Portrait 9:16). It sits over the canvas, never
 * accepts hit tests, and is never part of the composited frame.
 *
 * Drawing order is the original's: format first (dim bands sit under
 * everything), then grid, then guides. Every guide is stroked twice — a
 * 2 px black @0.55 casing and a 0.5 px white line (0.8 prominent /
 * 0.35 medium) — exactly `strokeGuide`.
 */
import { useEffect, useRef, useState, type RefObject } from 'react'
import { t as tx } from './i18n'

export type GuideId = 'actionSafe' | 'titleSafe' | 'center'
export type GridSize = 0 | 2 | 3 | 4 | 5
export type FormatId = 'scope' | 'wide' | 'square' | 'portrait'

export interface CanvasOverlayState {
  grid: GridSize
  guides: Record<GuideId, boolean>
  format: FormatId | null
}

export const EMPTY_OVERLAYS: CanvasOverlayState = {
  grid: 0,
  guides: { actionSafe: false, titleSafe: false, center: false },
  format: null
}

const GUIDES: { id: GuideId; label: string }[] = [
  { id: 'actionSafe', label: 'Action Safe' },
  { id: 'titleSafe', label: 'Title Safe' },
  { id: 'center', label: 'Center' }
]

const GRIDS: { size: GridSize; label: string }[] = [
  { size: 0, label: 'None' },
  { size: 2, label: '2 × 2' },
  { size: 3, label: '3 × 3' },
  { size: 4, label: '4 × 4' },
  { size: 5, label: '5 × 5' }
]

const FORMATS: { id: FormatId; label: string; ratio: number }[] = [
  { id: 'scope', label: 'Scope (2.39:1)', ratio: 2.39 },
  { id: 'wide', label: 'Wide (1.85:1)', ratio: 1.85 },
  { id: 'square', label: 'Square (1:1)', ratio: 1 },
  { id: 'portrait', label: 'Portrait (9:16)', ratio: 9 / 16 }
]

/** `CanvasGuideOverlay.safeZoneInset` - a fraction of each edge. */
const SAFE_INSET: Record<Exclude<GuideId, 'center'>, number> = {
  actionSafe: 0.035,
  titleSafe: 0.05
}

/** `AppTheme.Opacity` - the values the original strokes its guides with. */
const OPACITY_PROMINENT = 0.8
const OPACITY_MEDIUM = 0.35
const OPACITY_STRONG = 0.55

interface StageBox {
  x: number
  y: number
  w: number
  h: number
}

/** Track the target element's rect inside its stage, exactly as the transform overlay does. */
function useCanvasBox(targetRef: RefObject<HTMLElement>): StageBox {
  const [box, setBox] = useState<StageBox>({ x: 0, y: 0, w: 1, h: 1 })
  useEffect(() => {
    const target = targetRef.current
    const stage = target?.parentElement
    if (!target || !stage) return
    const measure = (): void => {
      const c = target.getBoundingClientRect()
      const s = stage.getBoundingClientRect()
      const next = { x: c.left - s.left, y: c.top - s.top, w: c.width, h: c.height }
      setBox((prev) =>
        prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h ? prev : next
      )
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(target)
    ro.observe(stage)
    return () => ro.disconnect()
  }, [targetRef])
  return box
}

/** `CanvasOverlayGeometry.contentRect(aspectRatio:in:)` - the letterboxed content rect. */
export function formatContentRect(
  box: StageBox,
  ratio: number
): { x: number; y: number; w: number; h: number } {
  if (!(ratio > 0) || box.w <= 0 || box.h <= 0) return { x: 0, y: 0, w: 0, h: 0 }
  const canvasAspect = box.w / box.h
  if (canvasAspect > ratio) {
    const w = box.h * ratio
    return { x: (box.w - w) / 2, y: 0, w, h: box.h }
  }
  const h = box.w / ratio
  return { x: 0, y: (box.h - h) / 2, w: box.w, h }
}

export function CanvasGuides({
  targetRef,
  state
}: {
  targetRef: RefObject<HTMLElement>
  state: CanvasOverlayState
}): JSX.Element | null {
  const box = useCanvasBox(targetRef)
  const active = state.grid > 0 || state.format !== null || Object.values(state.guides).some(Boolean)
  if (!active || box.w <= 1 || box.h <= 1) return null

  const w = box.w
  const h = box.h
  const line = (x1: number, y1: number, x2: number, y2: number, opacity: number, key: string): JSX.Element => (
    <g key={key}>
      <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="rgba(0,0,0,0.55)" strokeWidth={2} />
      <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={`rgba(255,255,255,${opacity})`} strokeWidth={0.5} />
    </g>
  )
  const rect = (
    x: number,
    y: number,
    rw: number,
    rh: number,
    opacity: number,
    key: string
  ): JSX.Element => (
    <g key={key}>
      <rect x={x} y={y} width={rw} height={rh} fill="none" stroke="rgba(0,0,0,0.55)" strokeWidth={2} />
      <rect
        x={x}
        y={y}
        width={rw}
        height={rh}
        fill="none"
        stroke={`rgba(255,255,255,${opacity})`}
        strokeWidth={0.5}
      />
    </g>
  )

  const parts: JSX.Element[] = []

  // Format reference: fill everything outside the target ratio with black @0.55,
  // then stroke the content rect (CanvasViewingOverlay.drawFormatReference).
  if (state.format) {
    const spec = FORMATS.find((f) => f.id === state.format)
    if (spec) {
      const c = formatContentRect(box, spec.ratio)
      if (c.w > 0 && c.h > 0 && (c.w < w - 0.5 || c.h < h - 0.5)) {
        parts.push(
          <g key="format">
            <path
              d={
                `M0 0H${w}V${h}H0Z` +
                `M${c.x} ${c.y}H${c.x + c.w}V${c.y + c.h}H${c.x}Z`
              }
              fill="rgba(0,0,0,0.55)"
              fillRule="evenodd"
            />
          </g>
        )
        parts.push(rect(c.x, c.y, c.w, c.h, OPACITY_MEDIUM, 'format-rect'))
      }
    }
  }

  // Grid: every interior division of the N×N cells.
  if (state.grid > 1) {
    for (let i = 1; i < state.grid; i++) {
      const pos = i / state.grid
      parts.push(line(w * pos, 0, w * pos, h, OPACITY_PROMINENT, `gv${i}`))
      parts.push(line(0, h * pos, w, h * pos, OPACITY_PROMINENT, `gh${i}`))
    }
  }

  // Safe zones and the centre cross.
  for (const guide of GUIDES) {
    if (!state.guides[guide.id]) continue
    if (guide.id === 'center') {
      const arm = 14
      parts.push(line(w / 2 - arm, h / 2, w / 2 + arm, h / 2, OPACITY_PROMINENT, 'center-h'))
      parts.push(line(w / 2, h / 2 - arm, w / 2, h / 2 + arm, OPACITY_PROMINENT, 'center-v'))
    } else {
      const inset = SAFE_INSET[guide.id]
      const dx = w * inset
      const dy = h * inset
      parts.push(
        rect(
          dx,
          dy,
          Math.max(1, w - dx * 2),
          Math.max(1, h - dy * 2),
          guide.id === 'titleSafe' ? OPACITY_PROMINENT : OPACITY_MEDIUM,
          guide.id
        )
      )
    }
  }

  return (
    <svg
      className="canvas-guides"
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
      width={box.w}
      height={box.h}
      viewBox={`0 0 ${box.w} ${box.h}`}
      aria-hidden="true"
    >
      {parts}
    </svg>
  )
}

/** A section row in the popover — the original's `selectionMenuLabel` with a check. */
function MenuCheck(props: { label: string; selected: boolean; onPick: () => void }): JSX.Element {
  return (
    <button className={`bar-menu-item${props.selected ? ' selected' : ''}`} onClick={props.onPick} role="menuitemradio" aria-checked={props.selected}>
      <span className="bar-menu-check">{props.selected ? '✓' : ''}</span>
      <span>{tx(props.label)}</span>
    </button>
  )
}

export function GuidesMenu({
  state,
  onChange
}: {
  state: CanvasOverlayState
  onChange: (next: CanvasOverlayState) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const active = state.grid > 0 || state.format !== null || Object.values(state.guides).some(Boolean)

  // Click-away and Escape close the menu (SwiftUI's Menu does both natively).
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const pickGrid = (size: GridSize): void => onChange({ ...state, grid: size })
  const toggleGuide = (id: GuideId): void =>
    onChange({ ...state, guides: { ...state.guides, [id]: !state.guides[id] } })
  const pickFormat = (id: FormatId | null): void => onChange({ ...state, format: id })

  return (
    <div className="bar-menu-root" ref={rootRef}>
      <button
        className={`btn${active ? ' active' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={tx('Canvas Guides')}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {tx('Guides')}
      </button>
      {open && (
        <div className="bar-menu" role="menu" aria-label={tx('Canvas Guides')}>
          <div className="bar-menu-section">{tx('Grid')}</div>
          {GRIDS.map((g) => (
            <MenuCheck key={g.size} label={g.label} selected={state.grid === g.size} onPick={() => pickGrid(g.size)} />
          ))}
          <div className="bar-menu-sep" />
          <div className="bar-menu-section">{tx('Safe Zones')}</div>
          {GUIDES.map((g) => (
            <MenuCheck key={g.id} label={g.label} selected={state.guides[g.id]} onPick={() => toggleGuide(g.id)} />
          ))}
          <div className="bar-menu-sep" />
          <div className="bar-menu-section">{tx('Format References')}</div>
          <MenuCheck label="None" selected={state.format === null} onPick={() => pickFormat(null)} />
          {FORMATS.map((f) => (
            <MenuCheck key={f.id} label={f.label} selected={state.format === f.id} onPick={() => pickFormat(f.id)} />
          ))}
          <div className="bar-menu-sep" />
          <button
            className="bar-menu-item"
            disabled={!active}
            onClick={() => onChange(EMPTY_OVERLAYS)}
            role="menuitem"
          >
            <span className="bar-menu-check" />
            <span>{tx('Hide Guides')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

