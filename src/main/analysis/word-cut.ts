/**
 * Word-cut planning — a direct port of `Transcription/WordCutPlanner.swift`.
 *
 * Given a clip's timeline words with `selected` flags, produce the frame
 * ranges to ripple-delete: each run of consecutive selected words is cut from
 * (half the kept gap into) the silence before it to (half the kept gap out of)
 * the silence after it, so neighbouring speech keeps a natural breathing room
 * controlled by `cutAggressiveness`.
 */
import { FrameRange, mergeRanges, msToFrames } from './frame-range'

export type CutAggressiveness = 'tight' | 'balanced' | 'loose'

export const CUT_AGGRESSIVENESS_VALUES: CutAggressiveness[] = ['tight', 'balanced', 'loose']

/** Kept gap in milliseconds between the words on either side of a cut. */
export function keptGapMs(aggressiveness: CutAggressiveness): number {
  switch (aggressiveness) {
    case 'tight': return 60
    case 'balanced': return 150
    case 'loose': return 320
  }
}

export { msToFrames }

export interface PlanWord {
  startFrame: number
  endFrame: number
  selected: boolean
}

export function cutRanges(
  rawWords: PlanWord[],
  clipStart: number,
  clipEnd: number,
  keepGapFrames: number
): FrameRange[] {
  const words = rawWords.filter((w) => w.endFrame > w.startFrame)
  if (!(clipEnd > clipStart) || words.length === 0) return []
  const half = Math.max(0, Math.floor(keepGapFrames / 2))

  const ranges: FrameRange[] = []
  let k = 0
  while (k < words.length) {
    if (!words[k].selected) {
      k += 1
      continue
    }
    let l = k
    while (l + 1 < words.length && words[l + 1].selected) l += 1
    const left = k > 0 ? words[k - 1].endFrame : clipStart
    const right = l + 1 < words.length ? words[l + 1].startFrame : clipEnd
    const runStart = words[k].startFrame
    const runEnd = words[l].endFrame
    const keepBefore = Math.min(Math.max(0, runStart - left), half)
    const keepAfter = Math.min(Math.max(0, right - runEnd), half)
    const start = Math.max(clipStart, Math.min(left + keepBefore, runStart))
    const end = Math.min(clipEnd, Math.max(runEnd, right - keepAfter))
    if (end > start) ranges.push({ start, end })
    k = l + 1
  }
  return mergeRanges(ranges)
}
