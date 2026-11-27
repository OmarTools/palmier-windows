import { describe, expect, it } from 'vitest'
import { DEFAULT_VIEW_ZOOM, restoreViewState, stashViewState } from './viewstate'

describe('per-timeline view state (EditorViewModel+Timelines)', () => {
  it('opens a timeline with no saved state at frame 0 and the Swift default scale', () => {
    expect(DEFAULT_VIEW_ZOOM).toBe(4)
    expect(restoreViewState(undefined, 120)).toEqual({
      playheadFrame: 0,
      zoom: 4,
      scrollX: 0
    })
  })

  it('restores a saved state as-is', () => {
    expect(restoreViewState({ playheadFrame: 42, zoom: 9.5, scrollX: 310 }, 120)).toEqual({
      playheadFrame: 42,
      zoom: 9.5,
      scrollX: 310
    })
  })

  it('clamps the playhead to the timeline end, like restoreActiveViewState', () => {
    expect(restoreViewState({ playheadFrame: 500, zoom: 4, scrollX: 0 }, 120).playheadFrame).toBe(120)
    expect(restoreViewState({ playheadFrame: -5, zoom: 4, scrollX: 0 }, 120).playheadFrame).toBe(0)
    // An empty timeline still restores to frame 0 rather than a negative frame.
    expect(restoreViewState({ playheadFrame: 500, zoom: 4, scrollX: 0 }, 0).playheadFrame).toBe(0)
  })

  it('clamps malformed saved values to the zoom range and non-negative scroll', () => {
    const low = restoreViewState({ playheadFrame: 1, zoom: 0.001, scrollX: -20 }, 10)
    expect(low.zoom).toBe(0.05)
    expect(low.scrollX).toBe(0)
    const high = restoreViewState({ playheadFrame: 1, zoom: 400, scrollX: 20 }, 10)
    expect(high.zoom).toBe(40)
  })

  it('stashes the live values with the same rounding the timeline uses', () => {
    expect(stashViewState(12.6, 7.25, 118)).toEqual({
      playheadFrame: 13,
      zoom: 7.25,
      scrollX: 118
    })
    expect(stashViewState(-3, 4, -1)).toEqual({ playheadFrame: 0, zoom: 4, scrollX: 0 })
  })

  it('round-trips a stashed state through restore', () => {
    const stashed = stashViewState(73.2, 6.5, 240.4)
    expect(restoreViewState(stashed, 200)).toEqual(stashed)
  })
})
