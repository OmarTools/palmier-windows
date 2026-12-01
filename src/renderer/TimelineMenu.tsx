/**
 * Timeline context menus — the port of `TimelineView.menu(for:)` (clips) and
 * `TimelineView.emptyAreaMenu` (bare lanes).
 *
 * Every mutating item goes out through the same MCP tools the agent uses
 * (`manage_clip_links`, `copy_clip_settings`, `sync_clips`, `change_cam`,
 * `manage_multicam`, `ripple_delete_ranges`, `set_active_timeline`), so a menu edit and an
 * agent edit are one shared undo history; selection-only items and the clipboard stay in
 * the renderer, as they do in the original. Menu entries this build has neither a model
 * nor a tool for are left out and listed in README.
 */
import { Fragment, useEffect, useRef, type ReactNode } from 'react'
import { clipEnd, type Clip, type Timeline, type Track } from '@shared/model'
import { useDoc, useManifest, useStore, type ClipMention } from './store'
import { clipboardEmpty, clipboardRows, copySelection, settingsSource } from './clipClipboard'
import { t } from './i18n'

/** Where an opened menu sits and what it was opened on. */
export type TimelineMenuState =
  | { kind: 'clip'; x: number; y: number; clipId: string; trackIndex: number; frame: number }
  | { kind: 'empty'; x: number; y: number; trackIndex: number; frame: number; gap: Gap | null }

/** `GapSelection` — an empty span between two clips on one track. */
export interface Gap {
  start: number
  end: number
}

// ---------------------------------------------------------------------------
// view-model helpers (ported from the EditorViewModel extensions the menu reads)
// ---------------------------------------------------------------------------

export function locate(timeline: Timeline, clipId: string): { track: Track; trackIndex: number; clip: Clip } | null {
  for (let trackIndex = 0; trackIndex < timeline.tracks.length; trackIndex++) {
    const track = timeline.tracks[trackIndex]
    const clip = track.clips.find((c) => c.id === clipId)
    if (clip) return { track, trackIndex, clip }
  }
  return null
}

/** `EditorViewModel.expandToLinkGroup(_:)` — the ids plus every linked partner. */
export function expandToLinkGroup(timeline: Timeline, ids: string[]): string[] {
  const out = new Set(ids)
  const groups = new Set<string>()
  for (const id of ids) {
    const group = locate(timeline, id)?.clip.linkGroupId
    if (group) groups.add(group)
  }
  if (groups.size) {
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        if (clip.linkGroupId && groups.has(clip.linkGroupId)) out.add(clip.id)
      }
    }
  }
  return [...out]
}

/**
 * `TimelineInputController.hitTestGap` — no clip may cover the frame, and there must be a
 * clip ahead of it (this port never offers a trailing gap, exactly as Swift doesn't).
 */
export function gapAt(track: Track, frame: number): Gap | null {
  if (track.clips.some((c) => frame >= c.startFrame && frame < clipEnd(c))) return null
  const nextStarts = track.clips.map((c) => c.startFrame).filter((s) => s > frame)
  if (!nextStarts.length) return null
  const ends = track.clips.map((c) => clipEnd(c)).filter((e) => e <= frame)
  return { start: ends.length ? Math.max(...ends) : 0, end: Math.min(...nextStarts) }
}

/** `EditorViewModel.syncSelection()` — reference plus targets, ranked the same way. */
function syncSelection(
  timeline: Timeline,
  selection: string[],
  hasAudio: (clip: Clip) => boolean
): { referenceClipId: string; targetClipIds: string[] } | null {
  const selected = timeline.tracks
    .flatMap((t) => t.clips)
    .filter((c) => selection.includes(c.id) && c.multicamGroupId === undefined)

  const units = new Map<string, Clip[]>()
  for (const clip of selected) {
    const key = clip.linkGroupId ?? clip.id
    const unit = units.get(key) ?? []
    unit.push(clip)
    units.set(key, unit)
  }

  const bearers: { unit: Clip[]; clip: Clip }[] = []
  for (const unit of units.values()) {
    const bearer =
      unit.find((c) => c.mediaType === 'audio' && hasAudio(c)) ??
      unit.find(hasAudio) ??
      unit.find((c) => c.mediaType === 'video')
    if (bearer) bearers.push({ unit, clip: bearer })
  }
  if (bearers.length < 2) return null

  const rank = (b: { unit: Clip[] }): [number, number, number] => [
    b.unit.some((c) => c.linkGroupId) ? 0 : 1,
    b.unit.some((c) => c.mediaType !== 'audio' && c.mediaType !== 'caption') ? 0 : 1,
    Math.min(...b.unit.map((c) => c.startFrame))
  ]
  const ordered = [...bearers].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2]
  })
  const targets = ordered
    .slice(1)
    .sort((a, b) => a.clip.startFrame - b.clip.startFrame)
    .map((b) => b.clip.id)
  return { referenceClipId: ordered[0].clip.id, targetClipIds: targets }
}

/** `AgentMention.makeDisplayName(from:)` — collapses spaces/hyphens into single dashes. */
function mentionName(raw: string): string {
  let out = ''
  let lastWasDash = false
  for (const ch of raw) {
    if (/\s/.test(ch) || ch === '-') {
      if (!lastWasDash) out += '-'
      lastWasDash = true
    } else {
      out += ch
      lastWasDash = false
    }
  }
  return out.replace(/^-+/, '').replace(/-+$/, '')
}

/** `formatTimecode(frame:fps:)` */
function timecode(frame: number, fps: number): string {
  if (fps <= 0) return '00:00:00:00'
  const abs = Math.abs(Math.round(frame))
  const totalSeconds = Math.floor(abs / fps)
  const two = (n: number): string => (n >= 0 && n < 10 ? `0${n}` : String(n))
  return `${two(Math.floor(totalSeconds / 3600))}:${two(Math.floor(totalSeconds / 60) % 60)}:${two(totalSeconds % 60)}:${two(abs % fps)}`
}

// ---------------------------------------------------------------------------
// menu rendering
// ---------------------------------------------------------------------------

interface ItemOpts {
  onClick?: () => void
  title?: string
  checked?: boolean
}

interface Props {
  menu: TimelineMenuState
  timeline: Timeline
  onClose: () => void
}

export function TimelineContextMenu({ menu, timeline, onClose }: Props): JSX.Element | null {
  const selection = useStore((s) => s.selection)
  const select = useStore((s) => s.select)
  const run = useStore((s) => s.run)
  const notify = useStore((s) => s.notify)
  const attachClipMentions = useStore((s) => s.attachClipMentions)
  const rangeSel = useStore((s) => s.rangeSel)
  const clearRangeSel = useStore((s) => s.clearRangeSel)
  const doc = useDoc()
  const manifest = useManifest()
  const rootRef = useRef<HTMLDivElement>(null)

  // Dismissal: click away or Escape — the same contract the media tile menu keeps.
  useEffect(() => {
    const onDown = (event: MouseEvent): void => {
      const el = rootRef.current
      if (el && event.target instanceof Node && el.contains(event.target)) return
      onClose()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const clicked = menu.kind === 'clip' ? locate(timeline, menu.clipId)?.clip ?? null : null
  if (menu.kind === 'clip' && !clicked) return null

  const fps = timeline.fps || 30
  const ordered = timeline.tracks.flatMap((t) => t.clips)
  /** `selectedClipIdsInTimelineOrder()` */
  const targets = ordered.filter((c) => selection.includes(c.id))
  const expandedIds = expandToLinkGroup(timeline, selection)
  const expanded = expandedIds.map((id) => locate(timeline, id)?.clip).filter((c): c is Clip => !!c)

  // `linkTargets(for:)` / `unlinkTargets(for:)`
  const linkGroups = new Set(expanded.map((c) => c.linkGroupId).filter((g): g is string => !!g))
  const ungrouped = expanded.length - expanded.filter((c) => c.linkGroupId).length
  const canLink =
    expanded.length >= 2 &&
    new Set(expanded.map((c) => c.mediaType)).size >= 2 &&
    !(linkGroups.size === 1 && ungrouped === 0)
  const canUnlink = expanded.some((c) => c.linkGroupId)

  const nameOf = (clip: Clip): string => {
    if (clip.mediaType === 'text' || clip.mediaType === 'caption') {
      const text = (clip.textContent ?? '').replace(/\s+/g, ' ').trim()
      return text || 'Text'
    }
    return manifest?.entries.find((e) => e.id === clip.mediaRef)?.name ?? clip.mediaRef
  }

  const hasAudio = (clip: Clip): boolean => {
    if (clip.mediaType === 'sequence') {
      const child = doc?.timelines.find((t) => t.id === clip.mediaRef)
      return !!child?.tracks.some((t) => t.type === 'audio' && t.clips.length > 0)
    }
    const entry = manifest?.entries.find((e) => e.id === clip.mediaRef)
    if (!entry) return false
    return entry.type === 'audio' || (entry.type === 'video' && entry.hasAudio !== false)
  }

  const trackLabel = (trackIndex: number): string => {
    const track = timeline.tracks[trackIndex]
    return track.name || `${track.type === 'audio' ? 'A' : 'V'}${trackIndex + 1}`
  }

  // ------------------------------------------------------------- actions
  const selectForward = (scope: 'track' | 'allTracks'): void => {
    if (!clicked) return
    const anchor = locate(timeline, clicked.id)
    if (!anchor) return
    const ids = new Set<string>()
    timeline.tracks.forEach((track, trackIndex) => {
      if (scope === 'track' && trackIndex !== anchor.trackIndex) return
      for (const clip of track.clips) if (clip.startFrame >= anchor.clip.startFrame) ids.add(clip.id)
    })
    select(expandToLinkGroup(timeline, [...ids]))
  }

  const paste = (trackIndex: number, frame: number): void => {
    void (async () => {
      const res = await window.palmier.pasteClips({
        entries: clipboardRows(),
        atTrack: trackIndex,
        atFrame: frame
      })
      if (!res.ok) {
        notify(`Paste failed: ${res.error}`, true)
        return
      }
      if (res.clipIds.length) select(res.clipIds)
      if (res.skipped.length) {
        notify(`Skipped ${res.skipped.join(', ')} — pasting it would nest this timeline inside itself.`, true)
      }
    })()
  }

  const addToChat = (): void => {
    const rows: ClipMention[] = []
    timeline.tracks.forEach((track, trackIndex) => {
      const label = trackLabel(trackIndex)
      for (const clip of track.clips) {
        if (!selection.includes(clip.id)) continue
        // `compactClipMentionLabel` + `disambiguatedClipMentionName`
        const short = mentionName(nameOf(clip)).slice(0, 24).replace(/-+$/, '')
        const base = mentionName(`${short}-${label}-${timecode(clip.startFrame, fps)}`)
        rows.push({ clipId: clip.id, name: base || `Clip-${clip.id.slice(0, 6)}` })
      }
    })
    if (rows.length) attachClipMentions(rows)
  }

  const item = (label: string, opts: ItemOpts = {}): JSX.Element =>
    opts.onClick ? (
      <button
        key={label}
        className={`ctx-item${opts.checked ? ' checked' : ''}`}
        title={opts.title}
        onClick={() => {
          onClose()
          opts.onClick?.()
        }}
      >
        {label}
      </button>
    ) : (
      <span key={label} className={`ctx-item disabled${opts.checked ? ' checked' : ''}`} title={opts.title}>
        {label}
      </span>
    )

  const sub = (label: string, children: ReactNode): JSX.Element => (
    <div className="ctx-item has-sub" role="menuitem" aria-haspopup="true">
      {label}
      <span className="ctx-arrow" aria-hidden="true">▸</span>
      <div className="ctx-menu ctx-sub">{children}</div>
    </div>
  )

  const groups: JSX.Element[][] = []

  if (menu.kind === 'clip' && clicked) {
    // ---- timeline actions: `TimelineView.menu(for:)` first group
    const timelineItems: JSX.Element[] = [
      item(t('Select Forward on Track'), { onClick: () => selectForward('track') }),
      item(t('Select Forward on All Tracks'), { onClick: () => selectForward('allTracks') }),
      item(t('Copy'), {
        onClick: () => {
          const n = copySelection(timeline, selection)
          if (n) notify(`Copied ${n} clip${n === 1 ? '' : 's'}`)
        }
      })
    ]
    if (!clipboardEmpty()) {
      timelineItems.push(item(t('Paste'), { onClick: () => paste(menu.trackIndex, menu.frame) }))
    }
    const source = settingsSource(timeline, clicked.mediaType)
    if (source) {
      const settingTargets = targets.filter((c) => c.id !== source.id && c.mediaType === clicked.mediaType)
      if (settingTargets.length) {
        timelineItems.push(
          item(t('Paste Settings'), {
            onClick: () =>
              void run('copy_clip_settings', {
                sourceClipId: source.id,
                targetClipIds: settingTargets.map((c) => c.id)
              })
          })
        )
      }
    }
    if (canLink) {
      timelineItems.push(
        item(t('Link'), { onClick: () => void run('manage_clip_links', { action: 'link', clipIds: expandedIds }) })
      )
    }
    if (canUnlink) {
      timelineItems.push(
        item(t('Unlink'), { onClick: () => void run('manage_clip_links', { action: 'unlink', clipIds: expandedIds }) })
      )
    }
    groups.push(timelineItems)

    // ---- AI: mentions in the composer, plus the signed-out `AI Edit` submenu
    groups.push([
      item(t('Add to Chat'), { onClick: addToChat }),
      item(t('AI Edit'), {
        title: t('AI Edit needs a Palmier account and generation models — not part of this build.')
      })
    ])

    // ---- nest: only `Open Timeline` maps onto a tool here (`set_active_timeline`)
    if (clicked.sourceClipType === 'sequence') {
      groups.push([
        item(t('Open Timeline'), { onClick: () => void run('set_active_timeline', { timelineId: clicked.mediaRef }) })
      ])
    }

    // ---- sync
    const syncPair = syncSelection(timeline, selection, hasAudio)
    if (syncPair) {
      groups.push([
        sub(
          t('Synchronize'),
          (['auto', 'audio', 'timecode'] as const).map((mode) =>
            item(mode === 'auto' ? t('Auto') : mode === 'audio' ? t('Audio') : t('Timecode'), {
              onClick: () =>
                void run('sync_clips', {
                  referenceClipId: syncPair.referenceClipId,
                  targetClipIds: syncPair.targetClipIds,
                  mode
                })
            })
          )
        )
      ])
    }

    // ---- multicam: `change_cam` switches the program over the clip's own span
    const group = clicked.multicamGroupId
      ? (doc?.multicamGroups ?? []).find((g) => g.id === clicked.multicamGroupId) ?? null
      : null
    if (group && clicked.mediaType !== 'audio') {
      const multicamItems: JSX.Element[] = []
      const angles = group.members.filter((m) => m.kind !== 'mic')
      if (angles.some((m) => m.mediaRef !== clicked.mediaRef)) {
        multicamItems.push(
          sub(
            t('Switch Angle'),
            angles.map((m) =>
              item(m.angleLabel, {
                checked: m.mediaRef === clicked.mediaRef,
                onClick: () =>
                  void run('change_cam', {
                    clipId: clicked.id,
                    entries: [{ range: [clicked.startFrame, clipEnd(clicked)], angle: m.angleLabel }]
                  })
              })
            )
          )
        )
      }
      multicamItems.push(
        item(t('Ungroup Multicam'), { onClick: () => void run('manage_multicam', { ungroup: { groupId: group.id } }) })
      )
      groups.push(multicamItems)
    }
  } else if (menu.kind === 'empty') {
    // ---- `TimelineView.emptyAreaMenu`
    const emptyItems: JSX.Element[] = []
    if (!clipboardEmpty()) {
      emptyItems.push(item(t('Paste'), { onClick: () => paste(menu.trackIndex, menu.frame) }))
    }
    const gap = menu.gap
    const track = timeline.tracks[menu.trackIndex]
    if (gap && gap.start > 0 && track?.type === 'video') {
      emptyItems.push(
        item(t('Create AI Transition'), {
          title: t('Generative transitions need a Palmier account and generation models — not part of this build.')
        })
      )
    }
    if (gap) {
      emptyItems.push(
        item(t('Ripple Delete Gap'), {
          onClick: () =>
            void run('ripple_delete_ranges', {
              trackIndex: menu.trackIndex,
              ranges: [[gap.start, gap.end]],
              units: 'frames'
            })
        })
      )
    }
    if (emptyItems.length) groups.push(emptyItems)
  }

  // `addTimelineRangeItems` — only the range's own Clear action is offered here; the
  // chat/save-range/switch-angle siblings need services this build does not ship.
  const clickedRange =
    !!rangeSel &&
    menu.frame >= Math.min(rangeSel.startFrame, rangeSel.endFrame) &&
    menu.frame < Math.max(rangeSel.startFrame, rangeSel.endFrame)
  if (clickedRange) {
    groups.push([
      item(t('Clear Range'), {
        onClick: () => {
          clearRangeSel()
          onClose()
        }
      })
    ])
  }

  const visible = groups.filter((g) => g.length)
  if (!visible.length) return null

  return (
    <div
      ref={rootRef}
      id="tl-ctx-menu"
      className="ctx-menu"
      style={{ left: menu.x, top: menu.y }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {visible.map((group, index) => (
        <Fragment key={index}>
          {index ? <div className="ctx-sep" /> : null}
          {group}
        </Fragment>
      ))}
    </div>
  )
}
