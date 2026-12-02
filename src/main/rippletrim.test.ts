/**
 * Shift+edge ripple trim - `EditorViewModel+Ripple.swift`'s `planRippleTrim`.
 *
 * The dragged clip, its linked partners and every follower on a sync-locked track move
 * through the plan as one `Ripple Trim` undo. These cases pin the three deltas the live
 * e2e also exercises: right-edge growth from source tail, right-edge shrink, the
 * `duration - 1` clamp and the sync-locked-left-room clamp (`blockedAtFrame`), plus the
 * left edge's sign flip (the clip start stays put; the head trim shortens the clip).
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { rippleTrimClip } from './rippletrim'
import { store } from './store'
import { makeClip, makeTimeline, makeTrack } from '@shared/model'

const timeline = () => store.doc.timelines[0]

const clip = (id: string) => {
  const hit = timeline().tracks.flatMap((t) => t.clips).find((c) => c.id === id)
  if (!hit) throw new Error(`missing ${id}`)
  return hit
}

beforeEach(() => {
  store.doc = {
    ...store.doc,
    activeTimelineId: 'tl1',
    timelines: [
      makeTimeline({
        id: 'tl1',
        tracks: [
          makeTrack({
            id: 'v1',
            type: 'video',
            clips: [
              // 90 timeline frames over 120 source frames - 30 of tail headroom.
              makeClip({
                id: 'lead', mediaRef: 'm1', startFrame: 0, durationFrames: 90,
                trimEndFrame: 30, linkGroupId: 'g1'
              }),
              makeClip({ id: 'follower', mediaRef: 'm1', startFrame: 90, durationFrames: 60 })
            ]
          }),
          makeTrack({
            id: 'a1',
            type: 'audio',
            clips: [
              makeClip({
                id: 'partner', mediaRef: 'm1', startFrame: 0, durationFrames: 90,
                trimEndFrame: 30, linkGroupId: 'g1', mediaType: 'audio', sourceClipType: 'audio'
              }),
              makeClip({
                id: 'tail', mediaRef: 'm1', startFrame: 120, durationFrames: 60,
                mediaType: 'audio', sourceClipType: 'audio'
              })
            ]
          })
        ]
      })
    ]
  }
})

describe('rippleTrimClip', () => {
  it('grows the right edge from source tail, resizes the linked partner and pushes followers', () => {
    const out = rippleTrimClip({ clipId: 'lead', edge: 'right', deltaFrames: 15 })
    expect(out.durationDelta).toBe(15)
    expect(clip('lead').durationFrames).toBe(105)
    expect(clip('lead').trimEndFrame).toBe(15)
    expect(clip('partner').durationFrames).toBe(105)
    expect(clip('follower').startFrame).toBe(105)
    expect(clip('tail').startFrame).toBe(135)

    expect(store.undo()).toBe('Ripple Trim')
    expect(clip('lead').durationFrames).toBe(90)
    expect(clip('follower').startFrame).toBe(90)
    expect(clip('tail').startFrame).toBe(120)
  })

  it('shrinks the right edge and pulls followers left', () => {
    const out = rippleTrimClip({ clipId: 'lead', edge: 'right', deltaFrames: -20 })
    expect(out.durationDelta).toBe(-20)
    expect(clip('lead').durationFrames).toBe(70)
    expect(clip('lead').trimEndFrame).toBe(50)
    expect(clip('partner').durationFrames).toBe(70)
    expect(clip('follower').startFrame).toBe(70)
    expect(clip('tail').startFrame).toBe(100)
    store.undo()
  })

  it('clamps an overshrink at duration - 1', () => {
    const out = rippleTrimClip({ clipId: 'lead', edge: 'right', deltaFrames: -1000 })
    expect(out.durationDelta).toBe(-89)
    expect(out.blockedAtFrame).toBeUndefined()
    expect(clip('lead').durationFrames).toBe(1)
    expect(clip('partner').durationFrames).toBe(1)
    expect(clip('follower').startFrame).toBe(1)
    store.undo()
  })

  it('honours the tightest sync-locked left room and reports the obstacle', () => {
    timeline().tracks.push(makeTrack({
      id: 'v2',
      type: 'video',
      clips: [
        makeClip({ id: 'obstacle', mediaRef: 'm1', startFrame: 50, durationFrames: 35 }),
        makeClip({ id: 'after', mediaRef: 'm1', startFrame: 90, durationFrames: 10 })
      ]
    }))

    const out = rippleTrimClip({ clipId: 'lead', edge: 'right', deltaFrames: -20 })
    expect(out.durationDelta).toBe(-5)
    expect(out.blockedAtFrame).toBe(85)
    expect(clip('lead').durationFrames).toBe(85)
    expect(clip('follower').startFrame).toBe(85)
    // The obstacle itself stays; the clip after it closes onto its old end.
    expect(clip('obstacle').startFrame).toBe(50)
    expect(clip('after').startFrame).toBe(85)
    store.undo()
  })

  it('flips the sign for a left-edge shrink and leaves the clip start in place', () => {
    const before = clip('lead').startFrame
    const out = rippleTrimClip({ clipId: 'lead', edge: 'left', deltaFrames: 15 })
    expect(out.durationDelta).toBe(-15)
    expect(clip('lead').startFrame).toBe(before)
    expect(clip('lead').trimStartFrame).toBe(15)
    expect(clip('lead').trimEndFrame).toBe(30)
    expect(clip('lead').durationFrames).toBe(75)
    expect(clip('follower').startFrame).toBe(75)
    expect(clip('tail').startFrame).toBe(105)
    store.undo()
  })

  it('is a no-op for a zero delta or a missing clip', () => {
    expect(rippleTrimClip({ clipId: 'lead', edge: 'right', deltaFrames: 0 }))
      .toEqual({ durationDelta: 0, resizedClipIds: [], shiftedClips: 0 })
    expect(() => rippleTrimClip({ clipId: 'nope', edge: 'right', deltaFrames: 5 }))
      .toThrow(/no clip 'nope'/)
  })
})
