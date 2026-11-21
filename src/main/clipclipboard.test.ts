/**
 * Clip paste (`EditorViewModel.pasteClips` + `cloneClipsAt`).
 *
 * The renderer hands main a frozen copy of the selection; main clones it in one undoable
 * transaction — fresh clip ids, link/caption groups remapped, multicam stamps dropped,
 * destination regions overwritten first, and nests refused when they'd close a cycle.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { pasteClips } from './clipclipboard'
import { store, ToolError } from './store'
import { makeClip, makeTimeline, makeTrack, type Clip, type Timeline } from '@shared/model'
import type { ClipboardClip } from '../shared/api'

const timelineOf = (): Timeline => store.doc.timelines[0]

const clipIdsOn = (trackIndex: number): string[] =>
  timelineOf().tracks[trackIndex].clips.map((c) => c.id)

function entry(clip: Clip, trackOffset = 0, frameOffset = 0): ClipboardClip {
  return { clip: structuredClone(clip), trackOffset, frameOffset }
}

beforeAll(() => {
  const linked = makeClip({ id: 'c1', mediaRef: 'm1', startFrame: 0, durationFrames: 60, linkGroupId: 'g1' })
  const partner = makeClip({ id: 'c2', mediaRef: 'm1', startFrame: 60, durationFrames: 60, linkGroupId: 'g1' })
  store.doc = {
    ...store.doc,
    activeTimelineId: 'tl1',
    timelines: [
      makeTimeline({
        id: 'tl1',
        tracks: [
          makeTrack({ id: 't1', type: 'video', clips: [linked, partner] }),
          makeTrack({ id: 't2', type: 'audio', clips: [] })
        ]
      }),
      makeTimeline({ id: 'tl2', tracks: [makeTrack({ id: 't3', type: 'video', clips: [] })] })
    ]
  }
})

describe('pasteClips', () => {
  it('clones onto the target track as one undoable "Paste Clip"', () => {
    const source = timelineOf().tracks[0].clips[0]
    const before = clipIdsOn(0)

    const out = pasteClips([entry(source)], 0, 200)
    expect(out.clipIds).toHaveLength(1)
    expect(out.clipIds[0]).not.toBe(source.id)

    const clips = timelineOf().tracks[0].clips
    expect(clips.map((c) => c.id)).toEqual([...before, out.clipIds[0]])
    expect(clips.at(-1)?.startFrame).toBe(200)

    expect(store.undo()).toBe('Paste Clip')
    expect(clipIdsOn(0)).toEqual(before)
  })

  it('gives each pasted clip a fresh id, and unlinks a copied link group of one', () => {
    const source = timelineOf().tracks[0].clips[0]
    expect(source.linkGroupId).toBe('g1')

    const [pasted] = pasteClips([entry(source, 0, 0)], 0, 400).clipIds
    const clone = timelineOf().tracks[0].clips.find((c) => c.id === pasted)
    expect(clone?.id).not.toBe('c1')
    // A lone copy of a linked clip must not stay welded to the original group.
    expect(clone?.linkGroupId).toBeUndefined()
    store.undo()
  })

  it('remaps both copies of a link group to one new group', () => {
    const clips = timelineOf().tracks[0].clips
    const out = pasteClips([entry(clips[0]), entry(clips[1])], 0, 600)
    expect(out.clipIds).toHaveLength(2)

    const pasted = timelineOf().tracks[0].clips.filter((c) => out.clipIds.includes(c.id))
    expect(pasted[0].linkGroupId).toBeTruthy()
    expect(pasted[0].linkGroupId).toBe(pasted[1].linkGroupId)
    expect(pasted[0].linkGroupId).not.toBe('g1')
    store.undo()
    expect(clipIdsOn(0)).toEqual(['c1', 'c2'])
  })

  it('drops the multicam stamp a copied clip carried', () => {
    const stamped = makeClip({
      id: 'mc1', mediaRef: 'm1', startFrame: 0, durationFrames: 30, multicamGroupId: 'mg1'
    })
    timelineOf().tracks[0].clips.push(stamped)
    const out = pasteClips([entry(stamped)], 0, 300)
    const clone = timelineOf().tracks[0].clips.find((c) => c.id === out.clipIds[0])
    expect(clone?.multicamGroupId).toBeUndefined()
    store.undo()
    timelineOf().tracks[0].clips = timelineOf().tracks[0].clips.filter((c) => c.id !== 'mc1')
  })

  it('refuses entries whose destination track type cannot hold them', () => {
    const audio = makeClip({ id: 'a1', mediaRef: 'm9', startFrame: 0, durationFrames: 30, mediaType: 'audio', sourceClipType: 'audio' })
    // video track (index 0) can't take an audio clip; the audio track can.
    expect(() => pasteClips([entry(audio)], 0, 0)).toThrow(ToolError)
    expect(() => pasteClips([entry(audio)], 0, 0)).toThrow(/nothing in the clipboard fits/)

    const out = pasteClips([entry(audio)], 1, 0)
    expect(out.clipIds).toHaveLength(1)
    store.undo()
  })

  it('skips a nest that would put this timeline inside itself, pasting the rest', () => {
    const nest = makeClip({
      id: 'n1', mediaRef: 'tl1', startFrame: 0, durationFrames: 30,
      mediaType: 'sequence', sourceClipType: 'sequence'
    })
    const plain = timelineOf().tracks[0].clips[0]
    const out = pasteClips([entry(nest), entry(plain)], 0, 900)
    expect(out.skipped).toEqual(['tl1'])
    expect(out.clipIds).toHaveLength(1)
    store.undo()
  })

  it('refuses outright when every entry is a cycle', () => {
    const nest = makeClip({
      id: 'n2', mediaRef: 'tl1', startFrame: 0, durationFrames: 30,
      mediaType: 'sequence', sourceClipType: 'sequence'
    })
    expect(() => pasteClips([entry(nest)], 0, 0)).toThrow(/nest this timeline inside itself/)
    expect(clipIdsOn(0)).toEqual(['c1', 'c2'])
  })
})
