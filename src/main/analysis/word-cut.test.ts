/**
 * WordCutPlanner tests — hand-computed ranges from the original's algorithm
 * (half kept-gap guards bounded by neighbouring words or clip edges).
 */
import { describe, expect, it } from 'vitest'
import { cutRanges, keptGapMs, msToFrames, CUT_AGGRESSIVENESS_VALUES, PlanWord } from './word-cut'

const W = (startFrame: number, endFrame: number, selected: boolean): PlanWord =>
  ({ startFrame, endFrame, selected })

describe('keptGapMs / msToFrames', () => {
  it('maps aggressiveness to the original kept gaps', () => {
    expect(CUT_AGGRESSIVENESS_VALUES).toEqual(['tight', 'balanced', 'loose'])
    expect(keptGapMs('tight')).toBe(60)
    expect(keptGapMs('balanced')).toBe(150)
    expect(keptGapMs('loose')).toBe(320)
  })

  it('rounds milliseconds to project frames', () => {
    expect(msToFrames(60, 30)).toBe(2) // 1.8 → 2
    expect(msToFrames(150, 30)).toBe(5) // 4.5 → 5
    expect(msToFrames(320, 30)).toBe(10) // 9.6 → 10
    expect(msToFrames(150, 60)).toBe(9)
  })
})

describe('cutRanges', () => {
  // keepGapFrames = 10 → half = 5
  const base: PlanWord[] = [
    W(100, 120, false),
    W(200, 240, false),
    W(300, 320, false),
    W(400, 440, false),
    W(500, 520, false)
  ]
  const select = (...indices: number[]): PlanWord[] =>
    base.map((w, i) => ({ ...w, selected: indices.includes(i) }))

  it('bounds a single-word cut by half the kept gap between neighbours', () => {
    // left neighbour ends 120, right starts 300 → [125, 295)
    expect(cutRanges(select(1), 0, 1000, 10)).toEqual([{ start: 125, end: 295 }])
  })

  it('extends a trailing run to the clip end minus half the kept gap', () => {
    // run W3+W4: left = 320, right = clipEnd 1000 → [325, 995)
    expect(cutRanges(select(3, 4), 0, 1000, 10)).toEqual([{ start: 325, end: 995 }])
  })

  it('keeps half the gap from the clip start when the run begins at index 0', () => {
    // left = clipStart 0 → keepBefore 5; right = W1.start 200 → keepAfter 5 → [5, 195)
    expect(cutRanges(select(0), 0, 1000, 10)).toEqual([{ start: 5, end: 195 }])
  })

  it('plans disjoint runs separately', () => {
    expect(cutRanges(select(1, 3), 0, 1000, 10)).toEqual([
      { start: 125, end: 295 },
      { start: 325, end: 495 }
    ])
  })

  it('caps the half-gap by the space actually available', () => {
    // Neighbours touch the run: no breathing room → cut exactly the run.
    const tight: PlanWord[] = [W(10, 20, false), W(20, 30, true), W(30, 40, false)]
    expect(cutRanges(tight, 0, 100, 10)).toEqual([{ start: 20, end: 30 }])
  })

  it('returns nothing for empty input, degenerate clips or zero-length words', () => {
    expect(cutRanges([], 0, 100, 10)).toEqual([])
    expect(cutRanges(select(1), 100, 100, 10)).toEqual([])
    expect(cutRanges([W(10, 10, true)], 0, 100, 10)).toEqual([])
  })

  it('ignores unselected words entirely', () => {
    // run at 0: clipStart..words[1].start; run at 2: words[1].end..words[3].start
    expect(cutRanges(select(0, 2), 0, 1000, 10)).toEqual([
      { start: 5, end: 195 },
      { start: 245, end: 395 }
    ])
  })
})
