/**
 * `executeTool`'s source-dependent blank handling.
 *
 * The original's `droppingAutofilledBlanks` (ToolExecutor) strips `null`/`''` before decode
 * because an LLM autofilling an optional field with a blank means "leave it alone". The
 * renderer, though, has to be able to *clear* a field — so blanks survive `manual` calls and
 * are still dropped from `agent` calls.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { executeTool } from './executor'
import { store } from '../store'
import { makeClip, makeTimeline, makeTrack } from '@shared/model'

/** `ok()` stringifies its receipt — the same JSON the renderer parses. */
function receipt<T>(out: { text: string }): T {
  return JSON.parse(out.text) as T
}

beforeAll(() => {
  // `import executor` pulls the whole tool surface in; give it a timeline with one clip.
  const timeline = makeTimeline({
    id: 'tl1',
    tracks: [
      makeTrack({ id: 't1', type: 'video', clips: [
        makeClip({ id: 'c1', mediaRef: 'm1', startFrame: 0, durationFrames: 60, transitionOut: { type: 'crossDissolve', durationFrames: 15 } })
      ] })
    ]
  })
  store.doc = { ...store.doc, timelines: [timeline], activeTimelineId: 'tl1' }
})

beforeEach(() => {
  store.doc.timelines[0].markers = []
})

describe("agent blanks are dropped (droppingAutofilledBlanks)", () => {
  it('treats comment: "" as autofill noise, so the update has nothing to change', async () => {
    const created = await executeTool('manage_markers', {
      action: 'create', name: 'M', startFrame: 10, comment: 'hi'
    })
    expect(created.isError).toBeFalsy()
    const markerId = receipt<{ created: { markerId: string } }>(created).created.markerId
    expect(markerId).toBeTruthy()

    const res = await executeTool('manage_markers', { action: 'update', markerId, comment: '' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('update requires markerId and at least one field to change')
    expect(store.doc.timelines[0].markers[0].comment).toBe('hi')
  })

  it('drops transitionOut: null, so set_clip_properties reports no property', async () => {
    const res = await executeTool('set_clip_properties', { clipIds: ['c1'], transitionOut: null })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('needs at least one property to apply')
    expect(store.doc.timelines[0].tracks[0].clips[0].transitionOut).toEqual({ type: 'crossDissolve', durationFrames: 15 })
  })
})

describe("manual blanks are intent and survive", () => {
  it('clears a marker comment to ""', async () => {
    const created = await executeTool('manage_markers', {
      action: 'create', name: 'M', startFrame: 10, comment: 'hi'
    })
    const markerId = receipt<{ created: { markerId: string } }>(created).created.markerId

    const res = await executeTool('manage_markers', { action: 'update', markerId, comment: '' }, 'manual')
    expect(res.isError).toBeFalsy()
    expect(store.doc.timelines[0].markers[0].comment).toBe('')
  })

  it('removes a transition on transitionOut: null', async () => {
    const res = await executeTool('set_clip_properties', { clipIds: ['c1'], transitionOut: null }, 'manual')
    expect(res.isError).toBeFalsy()
    expect(store.doc.timelines[0].tracks[0].clips[0].transitionOut).toBeUndefined()
  })
})
