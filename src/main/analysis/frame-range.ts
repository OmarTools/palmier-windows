/** Shared frame-range helpers (port of `RippleEngine.mergeRanges` / `FrameRange`). */

export interface FrameRange {
  start: number
  end: number
}

/** Sort and merge overlapping-or-touching ranges. */
export function mergeRanges(ranges: FrameRange[]): FrameRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start)
  const out: FrameRange[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end)
    else out.push({ start: r.start, end: r.end })
  }
  return out
}

/** `ToolExecutor.msToFrames` — milliseconds to project frames, rounded. */
export function msToFrames(ms: number, fps: number): number {
  return Math.round((ms / 1000) * fps)
}
