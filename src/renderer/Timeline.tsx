/**
 * Timeline — track lanes, ruler, clip drag/trim, playhead, and media drop.
 *
 * Every commit goes out as a tool call (`add_clips`, `move_clips`,
 * `set_clip_properties`, `split_clips`, `remove_clips`, `manage_tracks`), so edits
 * made here share the MCP undo history with agent edits.
 */
import { Fragment, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { flushSync } from 'react-dom'
import { clipEnd, type Clip, type Timeline, type TimelineMarker, type Track } from '@shared/model'
import { useStore, useTimeline, timelineFrames, type SlipPreviewState } from './store'
import { splitAtPlayhead } from './actions'
import { AudioMeter } from './AudioMeterView'
import { droppedPath } from './dropfiles'
import { MarkerEditor, rgbaToHex } from './MarkerEditor'
import { TimelineContextMenu, expandToLinkGroup, gapAt, locate, type TimelineMenuState } from './TimelineMenu'
import { KeyframeStrip } from './KeyframeStrip'
import {
  formatValue,
  hasActiveKeyframes,
  hasKeyframeAt,
  keyframeFrames,
  laneNavTargets,
  laneTarget,
  lanesForTrack,
  moveRow,
  navAround,
  PROPERTY_LABEL,
  removeRow,
  supportsKeyframes,
  toolProperty,
  upsertRow,
  valueAt,
  type AnimatableProperty
} from './keyframes'
import { CLIP_DETAIL_MIN_WIDTH, ClipVisual, clipDurationText, linkGroupOffsets, showsClipLabel } from './ClipVisuals'
import { placeWithSettingsCheck } from './SettingsMismatchDialog'
import { t } from './i18n'

/**
 * `Layout.trackHeader{Default,Minimum,Maximum}Width` — the header column carries its own
 * drag handle (`TimelineHeaderResizeHandleView`), so its width is state, not a constant.
 */
const HEADER_WIDTH = 160
const HEADER_MIN_WIDTH = 112
const HEADER_MAX_WIDTH = 320
/**
 * `Zoom.scrollSensitivity` — Option+scroll's `exp` curve in `applyZoom`. The pinch's
 * `Zoom.magnifySensitivity` (1.5) has no home here: a DOM `wheel` carries no
 * `NSEvent.magnification`, so Chromium's pinch rides the same curve (see the wheel listener).
 */
const ZOOM_SCROLL_SENSITIVITY = 0.04
/** `TrackSize.minHeight` / `maxHeight` / default fallback — a row is its track's own height. */
const TRACK_MIN_HEIGHT = 32
const TRACK_MAX_HEIGHT = 200
const RULER_HEIGHT = 26
/** `AppTheme.Timeline.keyframeLaneHeight` — one expanded lane row, header cell and body alike. */
const LANE_HEIGHT = 24
/**
 * `TimelineClipColor.defaultColor` — what the header's 3px colour strip paints. The port's
 * clip fills keep their own darker theme colours; this is the original's palette, which is
 * what a thin strip needs to stay legible.
 */
const TRACK_STRIP: Record<string, string> = {
  video: '#1d5878',
  audio: '#2e7765',
  image: '#715486',
  text: '#715486',
  caption: '#715486',
  generator: '#a07822',
  sequence: '#b9b29a'
}
// `AppTheme.TimelineMarker` — flag glyph size, range bar thickness, hit slop.
const FLAG_W = 10
const FLAG_H = 12
const RANGE_BAR_H = 4
const HIT_SLOP = 3

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value))

/** `ClipType`'s two zones — a reorder can only land inside the dragged track's own. */
const trackZone = (track: Track): 'audio' | 'visual' => (track.type === 'audio' ? 'audio' : 'visual')

/** `TrackSize` clamp — the same bounds `decodeTrack` applies to a stored `displayHeight`. */
const rowHeightOf = (track: Track, override?: { trackId: string; height: number } | null): number =>
  override && override.trackId === track.id
    ? override.height
    : clamp(track.displayHeight || 44, TRACK_MIN_HEIGHT, TRACK_MAX_HEIGHT)

/**
 * `reorderTrackLive` — the order a grip drag puts on screen. The document only changes on
 * mouse-up, as one `manage_tracks` reorder (the original's `commitTrackReorder`: a single
 * "Reorder Track" undo for the whole gesture).
 */
function previewOrder(
  tracks: Track[],
  reorder: { trackId: string; to: number } | null
): Track[] {
  if (!reorder) return tracks
  const from = tracks.findIndex((t) => t.id === reorder.trackId)
  if (from === -1) return tracks
  const next = [...tracks]
  const [moved] = next.splice(from, 1)
  next.splice(clamp(reorder.to, 0, next.length), 0, moved)
  return next
}

/** `TimelineGeometry.trackAt(y:)` — the row under `y`, measured in px below the ruler. */
function trackAtY(tops: number[], heights: number[], y: number): number {
  for (let i = 0; i < tops.length; i++) if (y < tops[i] + heights[i]) return i
  return Math.max(0, tops.length - 1)
}

interface DragState {
  kind: 'move' | 'trim-start' | 'trim-end' | 'slip'
  clipId: string
  originX: number
  originY: number
  trackIndex: number
  origStart: number
  origDuration: number
  origTrimStart: number
  origTrimEnd: number
  origTrackIndex: number
  speed: number
  delta: number
  deltaTrack: number
  /** Slip only: how far the source can travel left/right before it runs out. */
  slipMin?: number
  slipMax?: number
  /** `DragState.MoveClipDrag.isDuplicate` - Alt held when the move began. */
  duplicate?: boolean
  /** `DragState.TrimDrag.isRipple` - Shift held on a trim edge. */
  ripple?: boolean
}

/** `DragState.TimelineMarkerDrag` — Alt held while grabbing resizes instead of moving. */
interface MarkerDragState {
  markerId: string
  originX: number
  adjustsDuration: boolean
  origStart: number
  origDuration: number
  /** frames of movement, live-previewed while dragging */
  delta: number
}

const clipLabel = (clip: Clip, name?: string): string => {
  if (clip.mediaType === 'text' || clip.mediaType === 'caption') {
    const text = (clip.textContent ?? '').replace(/\s+/g, ' ').trim()
    return text.length ? text : 'Text'
  }
  return name ?? clip.mediaRef
}

const isVisual = (clip: Clip): boolean => clip.mediaType !== 'audio'

/**
 * `TimelineInputController.slipHeadroom` — how far a slip may travel, in timeline frames,
 * before the source runs out (`right = trimStart / speed`, `left = trimEnd / speed`),
 * taken as the tightest room across the clip *and* its linked partners.
 *
 * Returns null when nothing can slip: `isSlipEligible` refuses image, text, and
 * caption clips (no bounded source) and multicam members (they would drift from
 * the group).
 */
function slipHeadroom(timeline: Timeline, clip: Clip): { min: number; max: number } | null {
  const eligible = (c: Clip): boolean =>
    c.mediaType !== 'image' && c.mediaType !== 'text' && c.mediaType !== 'caption' && !c.multicamGroupId
  if (!eligible(clip)) return null
  let min = Infinity // how far left (source frames the clip can still reveal after)
  let max = Infinity // how far right (source frames it has already burned off)
  let any = false
  for (const id of expandToLinkGroup(timeline, [clip.id])) {
    const c = id === clip.id ? clip : locate(timeline, id)?.clip
    if (!c || !eligible(c)) continue
    any = true
    const speed = Math.max(0.001, c.speed || 1)
    min = Math.min(min, Math.floor(c.trimEndFrame / speed))
    max = Math.min(max, Math.floor(c.trimStartFrame / speed))
  }
  return any ? { min, max } : null
}

/**
 * `TimelineInputController.slipPreviewState` — the two-up's frame pair for a slip drag:
 * the clip's new first and last *source* frame, or its linked video partner's when the
 * grab is on audio. `applied` is the clamped source delta (positive = reveal earlier
 * material), so `in` is the window's new head and `out` is the last frame the clip will
 * consume at this delta (`sourceFramesConsumed = round(duration × speed)`).
 */
function slipPreviewState(timeline: Timeline, clipId: string, delta: number): SlipPreviewState | null {
  let display = locate(timeline, clipId)?.clip ?? null
  if (!display) return null
  if (display.mediaType !== 'video') {
    display = expandToLinkGroup(timeline, [clipId])
      .map((id) => locate(timeline, id)?.clip ?? null)
      .find((c): c is Clip => !!c && c.mediaType === 'video') ?? null
    if (!display) return null
  }
  const speed = display.speed || 1
  const sourceDelta = Math.round(delta * speed)
  const applied = Math.max(-display.trimEndFrame, Math.min(display.trimStartFrame, sourceDelta))
  const inFrame = display.trimStartFrame - applied
  const consumed = Math.max(0, Math.round(display.durationFrames * speed))
  return {
    mediaRef: display.mediaRef,
    inFrame,
    outFrame: inFrame + Math.max(0, consumed - 1)
  }
}

function tickStep(zoom: number, fps: number): { seconds: number; frameStep: number } {
  const candidates = [0.5, 1, 2, 5, 10, 15, 30, 60]
  for (const seconds of candidates) {
    const frameStep = Math.round(seconds * fps)
    if (frameStep * zoom >= 72) return { seconds, frameStep }
  }
  const frameStep = Math.round(300 * fps)
  return { seconds: 300, frameStep }
}

export function TimelinePanel(): JSX.Element {
  const timeline = useTimeline()
  const zoom = useStore((s) => s.zoom)
  const playhead = useStore((s) => s.playhead)
  const activeTimelineId = useStore((s) => s.activeTimelineId)
  const setScrollX = useStore((s) => s.setScrollX)
  const selection = useStore((s) => s.selection)
  const markerSel = useStore((s) => s.markerSel)
  const markerEditorId = useStore((s) => s.markerEditorId)
  const rangeSel = useStore((s) => s.rangeSel)
  const setRangeSel = useStore((s) => s.setRangeSel)
  const snapshot = useStore((s) => s.snapshot)
  const setPlayhead = useStore((s) => s.setPlayhead)
  const run = useStore((s) => s.run)
  const toggleSelect = useStore((s) => s.toggleSelect)
  const select = useStore((s) => s.select)
  const setMarkerSel = useStore((s) => s.setMarkerSel)
  const toggleMarkerSel = useStore((s) => s.toggleMarkerSel)
  const setMarkerEditor = useStore((s) => s.setMarkerEditor)
  const deleteSelectedMarkers = useStore((s) => s.deleteSelectedMarkers)
  const toolMode = useStore((s) => s.toolMode)
  const keyframeLanes = useStore((s) => s.keyframeLanes)
  const toggleKeyframeLane = useStore((s) => s.toggleKeyframeLane)

  const [drag, setDrag] = useState<DragState | null>(null)
  /** `externalDragIsRippleInsert` - Ctrl held over a lane, frame + lane for the badge. */
  const [dropHint, setDropHint] = useState<{ trackIndex: number; frame: number } | null>(null)
  const [markerDrag, setMarkerDrag] = useState<MarkerDragState | null>(null)
  /** right-click menu — `TimelineView.menu(for:)` / `emptyAreaMenu` */
  const [menu, setMenu] = useState<TimelineMenuState | null>(null)
  /** live draft while the marker editor is open (the original's `onPreview`). */
  const [markerDraft, setMarkerDraft] = useState<TimelineMarker | null>(null)
  /** Razor hover — `TimelineInputController.razorPreviewFrame`, the line the cut lands on. */
  const [razorFrame, setRazorFrame] = useState<number | null>(null)
  const lanesRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragState | null>(null)
  dragRef.current = drag
  const markerDragRef = useRef<MarkerDragState | null>(null)
  markerDragRef.current = markerDrag
  /**
   * `TimelineInputController`'s `.scrubPlayhead` drag — press on the ruler pauses the
   * clock and sets `isScrubbing` (`beginPlayheadScrub`); the move/up listeners live on
   * the window so the scrub keeps tracking outside the strip, exactly like the original
   * converting each `mouseDragged` through the view.
   */
  const rulerScrubRef = useRef<{
    wasPlaying: boolean
    ruler: HTMLElement
    move: (e: MouseEvent) => void
    up: () => void
  } | null>(null)

  // ------------------------------------------------------- track header column
  /** `Layout.trackHeaderDefaultWidth` → the drag handle's live width. */
  const [headWidth, setHeadWidth] = useState(HEADER_WIDTH)
  /** Live `displayHeight` while that track's bottom edge is being dragged. */
  const [rowOverride, setRowOverride] = useState<{ trackId: string; height: number } | null>(null)
  /** Where the grip is pointing — previewed on screen, committed on mouse-up. */
  const [reorder, setReorder] = useState<{ trackId: string; to: number } | null>(null)
  /** `TimelineHeaderView`'s three gestures; one at a time, cleared by mouse-up/Escape. */
  const headerDragRef = useRef<
    | { kind: 'head'; x: number; width: number }
    | { kind: 'height'; trackId: string; top: number }
    | { kind: 'reorder'; trackId: string }
    | null
  >(null)
  const rowOverrideRef = useRef(rowOverride)
  rowOverrideRef.current = rowOverride
  const reorderRef = useRef(reorder)
  reorderRef.current = reorder
  /** Row geometry for the pointer maths, refreshed each render (the `dragRef` pattern). */
  const geomRef = useRef<{ tops: number[]; heights: number[] }>({ tops: [], heights: [] })

  // `draggingExited`/`performDragOperation` both clear the ripple-insert hint; a drag
  // canceled outside the lanes only reports `dragend` on the source, which bubbles.
  useEffect(() => {
    const clear = (): void => setDropHint(null)
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
    }
  }, [])

  const totalFrames = timelineFrames(timeline)
  const contentWidth = Math.max(600, totalFrames * zoom + 400)

  const tracks = timeline?.tracks ?? []
  /** What's on screen: the grip drag's preview order, at each track's own height. */
  const order = previewOrder(tracks, reorder)
  const heights = order.map((track) => rowHeightOf(track, rowOverride))
  /** `TimelineGeometry.laneProperties` — a track draws its lanes only while ◆ is open. */
  const laneProps = order.map((track) => (keyframeLanes.includes(track.id) ? lanesForTrack(track) : []))
  const laneHeights = laneProps.map((lanes) => lanes.length * LANE_HEIGHT)
  const tops: number[] = []
  for (let i = 0, y = 0; i < heights.length; i++) {
    tops.push(y)
    y += heights[i] + laneHeights[i]
  }
  // `rowAtClientY` works in track *blocks*: a lane row belongs to the track above it,
  // so the header's height/reorder gestures reach through it.
  geomRef.current = { tops, heights: heights.map((h, i) => h + laneHeights[i]) }
  /** `ZoneLayout.firstAudioIndex` — where the audio zone (and its 2px divider) begins. */
  const firstAudio = order.findIndex((t) => t.type === 'audio')

  // The header width rides one custom property, so every `.tl-head` (and the ruler's) moves
  // together; `.tl-inner` and the playhead use the number directly.
  useEffect(() => {
    lanesRef.current?.style.setProperty('--head', `${headWidth}px`)
  }, [headWidth])

  /**
   * `restoreActiveViewState`'s `timelineScrollRestoreX` — after a switch (or on mount)
   * the lanes land on the refreshed `scrollX`. Only the switch is an effect trigger:
   * zooming and scrolling write `scrollX` themselves through `onScroll`.
   */
  useEffect(() => {
    const lanes = lanesRef.current
    if (!lanes) return
    lanes.scrollLeft = Math.max(0, useStore.getState().scrollX)
  }, [activeTimelineId])

  /**
   * `TimelineInputController.scrollWheel` / `magnify(with:)` / `applyZoom` — Option+scroll
   * zooms to the cursor, and a trackpad pinch zooms to the cursor too: Chromium reports a
   * pinch as a `wheel` with `ctrlKey` set, so the two chords share one path (Swift's
   * `1 + magnification * 1.5` needs an `NSEvent.magnification` no DOM event carries). Every
   * other wheel is left to `.tl-scroll`'s own scroller — plain two-finger scroll, with
   * Precision Touchpad momentum, and Shift+wheel horizontal are Swift's last line, "forward
   * to the enclosing NSScrollView", done by the platform instead of by us. React attaches
   * `wheel` passively, so owning a chord means a native listener that can `preventDefault`.
   */
  useEffect(() => {
    const lanes = lanesRef.current
    if (!lanes) return
    const onWheel = (event: WheelEvent): void => {
      if (!event.altKey && !event.ctrlKey) return
      // Chromium reports a trackpad pinch as a `wheel` with `ctrlKey` set, so a ctrl
      // wheel is only Swift's horizontal pan when it looks physical: one large
      // pixel-mode notch (or a line/page delta). A pinch is a stream of small pixel
      // deltas and keeps the zoom path below.
      const physicalCtrlWheel =
        event.ctrlKey &&
        !event.altKey &&
        (event.deltaMode !== 0 || Math.abs(event.deltaY) >= 24)
      if (physicalCtrlWheel) {
        event.preventDefault()
        // `scrollWheel`'s Cmd branch: `raw = deltaX || deltaY; delta = raw * 5;
        // scrollX = origin.x - delta`. Chromium's pixel delta is ~10x AppKit's, so a
        // pixel notch moves half its pixel count; line/page modes use AppKit's 5x.
        const raw =
          event.deltaMode === 0
            ? (event.deltaX || event.deltaY) / 10
            : event.deltaMode === 1
              ? event.deltaX || event.deltaY
              : (event.deltaX || event.deltaY) * 16
        lanes.scrollLeft = Math.max(0, lanes.scrollLeft - raw * 5)
        return
      }
      event.preventDefault()
      const zoom0 = useStore.getState().zoom
      // `applyZoom`'s anchor: the frame under the cursor, read before the scale moves.
      const head = parseFloat(lanes.style.getPropertyValue('--head')) || headWidth
      const viewportX = event.clientX - lanes.getBoundingClientRect().left
      const frameUnderCursor = Math.max(0, (lanes.scrollLeft + viewportX - head) / zoom0)
      // AppKit hands `scrollWheel` ~10 points per notch and Chromium ~100 px, so the delta
      // is scaled back to AppKit's unit first — same curve, same ≈1.49× per notch
      // (`exp(10 * 0.04)`), same direction (wheel up and pinch out both zoom in).
      const factor = Math.exp((-event.deltaY / 10) * ZOOM_SCROLL_SENSITIVITY)
      // `.tl-inner`'s width only follows the zoom after React commits, and the anchored
      // scroll has to be measured against that new width — so the commit is forced here
      // (this is a native listener, never a render) instead of being waited out.
      flushSync(() => {
        useStore.getState().setZoom(zoom0 * factor)
      })
      const zoom1 = useStore.getState().zoom
      // `guard newScale != editor.zoomScale` — a clamp at `minZoomScale`/`Zoom.max` is a
      // no-op, scroll included.
      if (zoom1 === zoom0) return
      // `max(0, …)` exactly as `applyZoom` leaves it; the element clamps the far end itself.
      lanes.scrollLeft = Math.max(0, head + frameUnderCursor * zoom1 - viewportX)
    }
    lanes.addEventListener('wheel', onWheel, { passive: false })
    return () => lanes.removeEventListener('wheel', onWheel)
    // The first render has no timeline (the async `getDoc` snapshot has not landed), so
    // `.tl-scroll` does not exist yet. Re-run when the timeline arrives and on a switch,
    // or the wheel listener would attach only after a header-width drag.
  }, [headWidth, timeline?.id])
  const { frameStep } = useMemo(() => tickStep(zoom, timeline?.fps || 30), [zoom, timeline?.fps])

  const nameOf = (clip: Clip): string => {
    const entry = snapshot?.manifest.entries.find((e) => e.id === clip.mediaRef)
    return clipLabel(clip, entry?.name)
  }

  /**
   * Out-of-sync offsets for the clip badge — `EditorViewModel.linkGroupOffsets()`,
   * one pass per doc/timeline change instead of the original's per-display cache.
   */
  const linkOffsets = useMemo(
    () => linkGroupOffsets(timeline, snapshot?.doc?.multicamGroups),
    [timeline, snapshot?.doc]
  )

  const snapTo = (frame: number, ignoreClipId?: string, ignoreMarkerIds?: ReadonlySet<string>): number => {
    if (!timeline) return Math.max(0, Math.round(frame))
    const tolerance = Math.max(1, Math.round(6 / Math.max(0.01, zoom)))
    let best = Math.max(0, Math.round(frame))
    let bestDist = tolerance + 1
    const candidates: number[] = [0, Math.round(playhead)]
    for (const t of timeline.tracks) {
      for (const c of t.clips) {
        if (c.id === ignoreClipId) continue
        candidates.push(c.startFrame, clipEnd(c))
      }
    }
    // `timelineMarkerSnapFrames(excludingMarkerIds:)` — a range contributes both ends.
    for (const m of timeline.markers) {
      if (ignoreMarkerIds?.has(m.id)) continue
      candidates.push(m.startFrame)
      if (m.durationFrames > 0) candidates.push(m.startFrame + m.durationFrames)
    }
    for (const sec of [1, 2, 5, 10, 30, 60]) candidates.push(Math.round(sec * (timeline.fps || 30)))
    for (const candidate of candidates) {
      const d = Math.abs(candidate - frame)
      if (d < bestDist) {
        bestDist = d
        best = candidate
      }
    }
    return bestDist <= tolerance ? best : Math.max(0, Math.round(frame))
  }

  // ------------------------------------------------------------ context menu
  /** `TimelineView.menu(for:)` — right-click a clip: select its link group, then open. */
  const openClipMenu = (event: ReactMouseEvent, clip: Clip, trackIndex: number): void => {
    if (!timeline) return
    event.preventDefault()
    event.stopPropagation()
    if (!selection.includes(clip.id)) select(expandToLinkGroup(timeline, [clip.id]))
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const frame = Math.max(0, clip.startFrame + Math.round((event.clientX - rect.left) / Math.max(0.01, zoom)))
    setMenu({
      kind: 'clip',
      x: Math.min(event.clientX, window.innerWidth - 260),
      y: Math.min(event.clientY, window.innerHeight - 340),
      clipId: clip.id,
      trackIndex,
      frame
    })
  }

  /** `TimelineView.emptyAreaMenu` — right-click bare lane: the gap under the pointer. */
  const openLaneMenu = (event: ReactMouseEvent, trackIndex: number): void => {
    if (!timeline) return
    event.preventDefault()
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const frame = Math.max(0, Math.round((event.clientX - rect.left) / Math.max(0.01, zoom)))
    const track = timeline.tracks[trackIndex]
    setMenu({
      kind: 'empty',
      x: Math.min(event.clientX, window.innerWidth - 260),
      y: Math.min(event.clientY, window.innerHeight - 260),
      trackIndex,
      frame,
      gap: track ? gapAt(track, frame) : null
    })
  }

  // A menu never outlives the timeline it was opened on.
  useEffect(() => {
    setMenu(null)
  }, [timeline?.id])

  /**
   * `slipPreview` — the viewer's two-up, published for exactly as long as a slip drag is
   * out. Every exit takes `drag` to null (mouse-up commits, Escape drops it), so one
   * effect covers the start, each delta change and both endings — and the *absence* of a
   * previewable clip (image, multicam, audio with no video partner) simply keeps it nil.
   */
  useEffect(() => {
    const s = useStore.getState()
    if (!drag || drag.kind !== 'slip') {
      if (s.slipPreview) s.setSlipPreview(null)
      return
    }
    const next = timeline ? slipPreviewState(timeline, drag.clipId, drag.delta) : null
    if (next) s.setSlipPreview(next)
    else if (s.slipPreview) s.setSlipPreview(null)
  }, [drag, timeline])

  /**
   * Escape — the half of `EditorWindowController` case 53 that has to happen inside the
   * timeline: `onCancelTimelineDrag()` plus `slipPreview = nil`. Drop the clip drag (and
   * with it the slip badge), the marker drag, and the track-header gestures (grip, height
   * edge, column width) without committing — nothing has been sent to the store yet,
   * because all of them commit on mouse-up — then let the app's own key handler clear the
   * selections and put the tool back to Pointer. A child's effect registers before its
   * parent's, so this listener also *fires* first, keeping Swift's order.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (dragRef.current) {
        dragRef.current = null
        setDrag(null)
      }
      if (markerDragRef.current) {
        markerDragRef.current = null
        setMarkerDrag(null)
      }
      if (headerDragRef.current) {
        headerDragRef.current = null
        setRowOverride(null)
        setReorder(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // ------------------------------------------------------------ marker dragging
  /** `beginMarkerDrag`: selecting the marker drops the clip selection; Alt resizes. */
  const beginMarkerDrag = (
    event: ReactMouseEvent,
    marker: TimelineMarker,
    clickCount = 1
  ): void => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    if (event.shiftKey) toggleMarkerSel(marker.id)
    else setMarkerSel([marker.id])
    if (clickCount >= 2) {
      setMarkerEditor(marker.id)
      return
    }
    setMarkerDrag({
      markerId: marker.id,
      originX: event.clientX,
      adjustsDuration: event.altKey,
      origStart: marker.startFrame,
      origDuration: marker.durationFrames,
      delta: 0
    })
  }

  const commitMarkerDrag = (state: MarkerDragState): void => {
    setMarkerDrag(null)
    if (!timeline || state.delta === 0) return
    const marker = timeline.markers.find((m) => m.id === state.markerId)
    if (!marker) return
    if (state.adjustsDuration) {
      const duration = Math.max(0, state.origDuration + state.delta)
      if (duration === state.origDuration) return
      void run('manage_markers', {
        action: 'update', markerId: marker.id, durationFrames: duration
      })
    } else {
      const start = Math.max(0, state.origStart + state.delta)
      if (start === state.origStart) return
      void run('manage_markers', { action: 'update', markerId: marker.id, startFrame: start })
    }
  }

  // ---------------------------------------------------------- header gestures
  /** Pointer → row index, measured from `.tl-inner` so a vertical scroll can't skew it. */
  const rowAtClientY = (clientY: number): number | null => {
    const inner = innerRef.current
    const { tops: rowTops, heights: rowHeights } = geomRef.current
    if (!inner || !rowTops.length) return null
    const y = clientY - inner.getBoundingClientRect().top - RULER_HEIGHT
    return trackAtY(rowTops, rowHeights, y)
  }

  /**
   * `TimelineHeaderView.mouseDown` — the three things a header pointer-down can start:
   * the column-width handle, this track's 6px height edge, and the reorder grip. All
   * three live in `headerDragRef` and resolve in `onUp`.
   */
  const onHeaderGesture = (
    event: ReactMouseEvent,
    kind: 'head' | 'height' | 'reorder',
    trackId?: string
  ): void => {
    if (event.button !== 0) return
    if (kind !== 'head' && !trackId) return
    event.preventDefault()
    event.stopPropagation()
    if (kind === 'head') {
      headerDragRef.current = { kind: 'head', x: event.clientX, width: headWidth }
      return
    }
    const track = tracks.find((t) => t.id === trackId)
    if (!track) return
    if (kind === 'reorder') {
      headerDragRef.current = { kind: 'reorder', trackId: track.id }
      setReorder({ trackId: track.id, to: tracks.findIndex((t) => t.id === track.id) })
      return
    }
    // `hitTestResizeHandle` — a 6px strip straddling the row's bottom edge, header-side.
    const row = (event.currentTarget as HTMLElement).closest('.tl-row') as HTMLElement | null
    headerDragRef.current = { kind: 'height', trackId: track.id, top: row?.getBoundingClientRect().top ?? 0 }
    setRowOverride({ trackId: track.id, height: rowHeightOf(track) })
  }

  // ---------------------------------------------------------------- dragging
  const beginDrag = (
    event: ReactMouseEvent,
    kind: DragState['kind'],
    clip: Clip,
    trackIndex: number
  ): void => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const mode = useStore.getState().toolMode

    // Razor outranks both selection and the trim handles — `mouseDown` checks
    // `toolMode == .razor` before it ever hit-tests an edge. One click, one cut,
    // snapped to the playhead / markers / clip edges like every other frame probe.
    if (mode === 'razor') {
      useStore.getState().setMarkerSel([])
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
      const at = snapTo(clip.startFrame + (event.clientX - rect.left) / Math.max(0.01, zoom), clip.id)
      if (at > clip.startFrame && at < clipEnd(clip)) {
        void run('split_clips', { splits: [{ clipId: clip.id, atFrame: at }] })
      }
      return
    }

    // `let trimEdge = isOption ? nil : Self.trimEdge(...)` - Option suppresses the
    // trim handles, so an Option grab on an edge falls through to a clip move (and,
    // because Option was held, that move duplicates).
    if (event.altKey && (kind === 'trim-start' || kind === 'trim-end')) kind = 'move'

    if (!selection.includes(clip.id)) {
      if (event.shiftKey) toggleSelect(clip.id)
      else select([clip.id])
    } else if (event.shiftKey) {
      toggleSelect(clip.id)
      return
    }

    // Trim tool on a clip *body* slips: shift which source range plays without moving
    // the clip. The edge handles keep trimming in every mode (`trimEdge` is checked
    // first in Swift too).
    if (mode === 'trim' && kind === 'move') {
      if (!timeline) return
      const room = slipHeadroom(timeline, clip)
      if (!room) {
        if (clip.multicamGroupId) {
          useStore.getState().notify(
            t("Can't slip a multicam clip — it would go out of sync with the group."),
            true
          )
        }
        return
      }
      setDrag({
        kind: 'slip',
        clipId: clip.id,
        originX: event.clientX,
        originY: event.clientY,
        trackIndex,
        origStart: clip.startFrame,
        origDuration: clip.durationFrames,
        origTrimStart: clip.trimStartFrame,
        origTrimEnd: clip.trimEndFrame,
        origTrackIndex: trackIndex,
        speed: clip.speed || 1,
        delta: 0,
        deltaTrack: 0,
        slipMin: -room.min,
        slipMax: room.max
      })
      return
    }

    setDrag({
      kind,
      clipId: clip.id,
      originX: event.clientX,
      originY: event.clientY,
      trackIndex,
      origStart: clip.startFrame,
      origDuration: clip.durationFrames,
      origTrimStart: clip.trimStartFrame,
      origTrimEnd: clip.trimEndFrame,
      origTrackIndex: trackIndex,
      speed: clip.speed || 1,
      delta: 0,
      deltaTrack: 0,
      duplicate: kind === 'move' && event.altKey,
      // `let rippleTrim = isShift && onTrimHandle` - Option already turned an edge
      // grab into a duplicate move above, so the two gestures never collide.
      ripple: event.shiftKey && (kind === 'trim-start' || kind === 'trim-end')
    })
  }

  const commitDrag = (state: DragState): void => {
    if (!timeline) {
      setDrag(null)
      return
    }
    // `mouseUp` breaks before resolving a same-row, same-frame drop; a cross-track
    // drop still commits even when the clip never moved horizontally.
    if (state.delta === 0 && !(state.kind === 'move' && state.deltaTrack !== 0)) {
      setDrag(null)
      return
    }
    const findClip = (): { clip: Clip; index: number } | null => {
      for (let i = 0; i < timeline.tracks.length; i++) {
        const clip = timeline.tracks[i].clips.find((c) => c.id === state.clipId)
        if (clip) return { clip, index: i }
      }
      return null
    }
    const found = findClip()
    if (!found) {
      setDrag(null)
      return
    }
    const { clip } = found
    void (async () => {
      if (state.kind === 'move') {
        const toFrame = Math.max(0, state.origStart + state.delta)
        const toTrack = state.origTrackIndex + state.deltaTrack
        // Option+drag landing - `duplicateClipsToPositions`. The original stays put,
        // the clone clears its destination region, and the clone becomes the selection.
        if (state.duplicate) {
          const res = await window.palmier.duplicateClips({ clipId: state.clipId, toTrack, toFrame })
          if (res.ok) {
            if (res.clipIds.length) useStore.getState().select(res.clipIds)
          } else {
            useStore.getState().notify(`Duplicate Clip: ${res.error}`, true)
          }
          setDrag(null)
          return
        }
        const moves: Record<string, unknown>[] = [{ clipId: state.clipId, toFrame }]
        if (toTrack !== state.origTrackIndex && toTrack >= 0 && toTrack < timeline.tracks.length) {
          moves[0].toTrack = toTrack
        }
        await run('move_clips', { moves })
      } else if (state.kind === 'slip') {
        // Positive delta = drag right = reveal earlier material:
        // trimStart -= sourceDelta, trimEnd += sourceDelta (`commitSlip`).
        const delta = Math.max(state.slipMin ?? 0, Math.min(state.slipMax ?? 0, state.delta))
        const eligible = (c: Clip): boolean =>
          c.mediaType !== 'image' && c.mediaType !== 'text' && c.mediaType !== 'caption' && !c.multicamGroupId
        const targets = expandToLinkGroup(timeline, [state.clipId])
          .map((id) => (id === state.clipId ? clip : locate(timeline, id)?.clip))
          .filter((c): c is Clip => !!c && eligible(c))
        // `set_clip_properties` applies one value set per call, so a linked group slips
        // one step per partner — the shared delta is already clamped to the tightest room.
        for (const target of targets) {
          const sourceDelta = Math.round(delta * (target.speed || 1))
          await run('set_clip_properties', {
            clipIds: [target.id],
            trimStartFrame: Math.max(0, target.trimStartFrame - sourceDelta),
            trimEndFrame: Math.max(0, target.trimEndFrame + sourceDelta)
          })
        }
      } else if ((state.kind === 'trim-start' || state.kind === 'trim-end') && state.ripple) {
        // `rippleTrimClip(clipId:edge:deltaFrames:propagateToLinked:)` - the whole
        // linked group resizes and every later clip shifts in one undo step.
        const res = await window.palmier.rippleTrim({
          clipId: state.clipId,
          edge: state.kind === 'trim-start' ? 'left' : 'right',
          deltaFrames: state.delta,
          propagateToLinked: true
        })
        if (!res.ok) useStore.getState().notify(`Ripple Trim: ${res.error}`, true)
      } else if (state.kind === 'trim-end') {
        const duration = Math.max(1, state.origDuration + state.delta)
        await run('set_clip_properties', {
          clipIds: [state.clipId],
          durationFrames: duration,
          trimEndFrame: Math.max(0, state.origTrimEnd - (duration - state.origDuration) * state.speed)
        })
      } else {
        const shift = Math.max(
          -Math.floor(state.origTrimStart / state.speed),
          Math.min(state.origDuration - 1, state.delta)
        )
        const newStart = Math.max(0, state.origStart + shift)
        await run('move_clips', { moves: [{ clipId: state.clipId, toFrame: newStart }] })
        await run('set_clip_properties', {
          clipIds: [state.clipId],
          durationFrames: Math.max(1, state.origDuration - shift),
          trimStartFrame: Math.round(state.origTrimStart + shift * state.speed)
        })
      }
      setDrag(null)
    })()
  }

  const onMove = (event: ReactMouseEvent): void => {
    // The header's gesture owns the pointer first — `TimelineHeaderView.mouseDragged`.
    const header = headerDragRef.current
    if (header) {
      if (header.kind === 'head') {
        setHeadWidth(clamp(header.width + (event.clientX - header.x), HEADER_MIN_WIDTH, HEADER_MAX_WIDTH))
      } else if (header.kind === 'height') {
        // `TimelineHeaderView.mouseDragged` measures past the lanes — they hang off the
        // track's block but never count towards `displayHeight`.
        const at = order.findIndex((t) => t.id === header.trackId)
        setRowOverride({
          trackId: header.trackId,
          height: clamp(
            Math.round(event.clientY - header.top - (laneHeights[at] ?? 0)),
            TRACK_MIN_HEIGHT,
            TRACK_MAX_HEIGHT
          )
        })
      } else {
        // `reorderTrackLive` — the row under the pointer is where the track lands, held
        // inside its own type zone exactly the way `manage_tracks` validates the target.
        const at = rowAtClientY(event.clientY)
        const from = tracks.findIndex((t) => t.id === header.trackId)
        if (at !== null && from !== -1) {
          const zone = trackZone(tracks[from])
          let lo = from
          let hi = from
          for (let i = 0; i < tracks.length; i++) {
            if (trackZone(tracks[i]) !== zone) continue
            if (i < lo) lo = i
            if (i > hi) hi = i
          }
          const to = clamp(at, lo, hi)
          if (reorderRef.current?.to !== to) setReorder({ trackId: header.trackId, to })
        }
      }
      return
    }
    // Razor hover — `razorPreviewFrame`: the frame the next click will cut, shown as a
    // guide line so the pointer and the eventual split agree.
    if (!dragRef.current && !markerDragRef.current) {
      if (toolMode === 'razor') {
        const el = (event.target as HTMLElement | null)?.closest?.('.tl-clip') as HTMLElement | null
        const start = Number(el?.dataset.start ?? Number.NaN)
        if (el && Number.isFinite(start)) {
          const rect = el.getBoundingClientRect()
          const at = snapTo(start + (event.clientX - rect.left) / Math.max(0.01, zoom), el.dataset.clip)
          if (at !== razorFrame) setRazorFrame(at)
        } else if (razorFrame !== null) {
          setRazorFrame(null)
        }
      } else if (razorFrame !== null) {
        setRazorFrame(null)
      }
    }
    const mstate = markerDragRef.current
    if (mstate) {
      const dx = (event.clientX - mstate.originX) / Math.max(0.01, zoom)
      if (mstate.adjustsDuration) {
        // Alt-drag: the END follows the cursor (`end = max(start, snapped)`).
        const end = snapTo(mstate.origStart + mstate.origDuration + dx, undefined, new Set([mstate.markerId]))
        const duration = Math.max(0, end - mstate.origStart)
        setMarkerDrag({ ...mstate, delta: duration - mstate.origDuration })
      } else {
        const raw = Math.max(0, mstate.origStart + dx)
        // `snapped(raw, probes: [0, durationFrames])` — a range snaps from either end.
        const ignored = new Set([mstate.markerId])
        const snappedStart = snapTo(raw, undefined, ignored)
        const snappedEnd = snapTo(raw + mstate.origDuration, undefined, ignored) - mstate.origDuration
        const start = Math.abs(snappedEnd - raw) < Math.abs(snappedStart - raw)
          ? Math.max(0, Math.round(snappedEnd))
          : snappedStart
        setMarkerDrag({ ...mstate, delta: start - mstate.origStart })
      }
      return
    }
    const state = dragRef.current
    if (!state) return
    const dx = (event.clientX - state.originX) / Math.max(0.01, zoom)
    if (state.kind === 'move') {
      const rawStart = state.origStart + dx
      // Rows are one track's own height each now, so a cross-track move aims at the row
      // under the pointer instead of counting fixed-height lanes (`trackAt(y:)`).
      const at = rowAtClientY(event.clientY)
      setDrag({
        ...state,
        delta: snapTo(rawStart, state.clipId) - state.origStart,
        deltaTrack: (at ?? state.origTrackIndex) - state.origTrackIndex
      })
    } else if (state.kind === 'trim-end') {
      setDrag({ ...state, delta: snapTo(state.origStart + state.origDuration + dx, state.clipId) - (state.origStart + state.origDuration) })
    } else if (state.kind === 'slip') {
      // No snapping: a slip is a grab on the source, not on the timeline grid.
      const delta = Math.max(state.slipMin ?? 0, Math.min(state.slipMax ?? 0, Math.round(dx)))
      setDrag({ ...state, delta })
    } else {
      setDrag({ ...state, delta: snapTo(state.origStart + dx, state.clipId) - state.origStart })
    }
  }

  const onUp = (): void => {
    // Header gestures commit here too — `TimelineHeaderView.mouseUp`.
    const header = headerDragRef.current
    if (header) {
      headerDragRef.current = null
      if (header.kind === 'head') return // the column width is view state, already applied
      if (header.kind === 'height') {
        const live = rowOverrideRef.current
        setRowOverride(null)
        if (!live || live.trackId !== header.trackId) return
        const track = tracks.find((t) => t.id === header.trackId)
        if (!track || live.height === rowHeightOf(track)) return
        void window.palmier.setTrackHeight({ trackId: header.trackId, height: live.height }).then((res) => {
          if (!res.ok) useStore.getState().notify(`Resize Track: ${res.error}`, true)
        })
        return
      }
      const live = reorderRef.current
      setReorder(null)
      if (!live || live.trackId !== header.trackId) return
      const from = tracks.findIndex((t) => t.id === header.trackId)
      if (from === -1 || live.to === from) return
      // One `manage_tracks` reorder — the original's `commitTrackReorder(before:)`, one undo.
      void run('manage_tracks', { reorder: [{ trackId: header.trackId, to: live.to }] })
      return
    }
    const mstate = markerDragRef.current
    if (mstate) {
      commitMarkerDrag(mstate)
      return
    }
    const state = dragRef.current
    if (state) commitDrag(state)
    else setDrag(null)
  }

  /** Leaving the lanes takes the razor guide with it (and commits any header gesture). */
  const onLeave = (): void => {
    onUp()
    if (razorFrame !== null) setRazorFrame(null)
  }

  // ------------------------------------------------------------------ drop

  /** A tool receipt carries its payload as JSON in `text`; non-JSON means the tool erred. */
  const importReceipt = (text: string): { mediaRef?: string; type?: string; name?: string } | null => {
    try {
      return JSON.parse(text) as { mediaRef?: string; type?: string; name?: string }
    } catch {
      return null
    }
  }

  /** Target the hovered lane only when its type suits the asset; else the tool picks one. */
  const clipArgs = (
    mediaRef: string,
    wantsAudio: boolean,
    track: Track | null,
    trackIndex: number,
    startFrame: number,
    source?: [number, number]
  ): Record<string, unknown> => {
    const entry: Record<string, unknown> = { mediaRef, startFrame }
    // A search hit drags a *segment* — `assetDragString(forAssetId:segment:)` — so the drop
    // places exactly that source range (seconds, half-open) instead of the whole asset.
    if (source) entry.source = source
    const args: Record<string, unknown> = { entries: [entry] }
    if (track && (wantsAudio ? track.type === 'audio' : track.type === 'video')) {
      ;(args.entries as Record<string, unknown>[])[0].trackIndex = trackIndex
    }
    return args
  }

  /**
   * The lane an insert edit uses: the hovered one when its type fits, otherwise the
   * first compatible lane (Swift's `resolveDropPlan` mirrors a visual drop off the audio
   * zone instead of refusing it). -1 means the timeline has no such track, in which
   * case the caller falls back to `add_clips`, which can create one.
   */
  const rippleTrackIndex = (wantsAudio: boolean, preferred: Track | null, preferredIndex: number): number => {
    const fits = (t: Track): boolean => (wantsAudio ? t.type === 'audio' : t.type !== 'audio')
    if (preferred && fits(preferred)) return preferredIndex
    return timeline ? timeline.tracks.findIndex(fits) : -1
  }

  /**
   * `TimelineView.registerForDraggedTypes([.fileURL])` - a file dropped from Explorer is
   * imported first, then placed at the drop frame the same way the media panel's own
   * tile would land. The whole drop shares one settings check
   * (`addClipsWithSettingsCheck`), so a mismatched batch pauses once and lands together.
   * Ctrl turns it into `insert_clips`: visuals and audio-only files each open a gap on
   * their own track (one undo per group), exactly like `placeDroppedAssets(ripple:)`.
   */
  const dropFiles = async (
    files: File[],
    track: Track | null,
    trackIndex: number,
    startFrame: number,
    insert: boolean
  ): Promise<void> => {
    const placements: { mediaRef: string; audio: boolean }[] = []
    const subtitles: { mediaRef: string; name?: string }[] = []
    for (const file of files) {
      const path = droppedPath(file)
      if (!path) {
        useStore.getState().notify(t('Could not read the dropped file path.'), true)
        continue
      }
      const res = await run('import_media', { source: { path } })
      if (!res) continue
      const payload = importReceipt(res.text)
      if (!payload?.mediaRef) continue
      // `TimelineView`'s Finder drop splits subtitle files out: they become caption
      // clips (`placeCaptions(fromSubtitleAssets:)`), never timeline clips.
      if (payload.type === 'subtitle') {
        subtitles.push({ mediaRef: payload.mediaRef, name: payload.name })
        continue
      }
      placements.push({ mediaRef: payload.mediaRef, audio: payload.type === 'audio' })
    }
    for (const sub of subtitles) {
      const ok = await run('add_captions', { subtitleMediaRef: sub.mediaRef })
      if (ok) {
        useStore.getState().notify(
          `Added captions from ${sub.name ?? 'subtitle file'}`
        )
      }
    }
    if (!placements.length) return
    await placeWithSettingsCheck(
      placements.map((p) => p.mediaRef),
      async () => {
        if (insert) {
          for (const wantsAudio of [false, true]) {
            const group = placements.filter((p) => p.audio === wantsAudio)
            if (!group.length) continue
            const at = rippleTrackIndex(wantsAudio, track, trackIndex)
            if (at === -1) {
              // No compatible lane to open a gap on - let `add_clips` make one.
              for (const p of group) {
                await run('add_clips', clipArgs(p.mediaRef, p.audio, track, trackIndex, startFrame))
              }
            } else {
              await run('insert_clips', {
                trackIndex: at,
                atFrame: startFrame,
                entries: group.map((p) => ({ mediaRef: p.mediaRef }))
              })
            }
          }
          return
        }
        let placed = 0
        for (const p of placements) {
          const args = clipArgs(p.mediaRef, p.audio, track, trackIndex, startFrame)
          if (await run('add_clips', args)) placed++
        }
        if (placed) useStore.getState().notify(`Imported and placed ${placed} clip${placed === 1 ? '' : 's'}`)
      }
    )
  }

  /** `externalDragFrame` - the ripple-insert badge follows the snapped pointer. */
  const onLaneOver = (event: DragEvent, trackIndex: number): void => {
    event.preventDefault()
    if (!timeline) return
    const types = Array.from(event.dataTransfer?.types ?? [])
    const external = types.includes('Files') || types.includes('application/x-palmier-media')
    if (!external || !event.ctrlKey) {
      setDropHint((hint) => (hint ? null : hint))
      return
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const frame = Math.max(0, Math.round(snapTo((event.clientX - rect.left) / Math.max(0.01, zoom))))
    setDropHint((hint) =>
      hint && hint.trackIndex === trackIndex && hint.frame === frame ? hint : { trackIndex, frame }
    )
  }

  const onLaneLeave = (event: DragEvent, trackIndex: number): void => {
    const next = event.relatedTarget as Node | null
    if (next && (event.currentTarget as HTMLElement).contains(next)) return
    setDropHint((hint) => (hint && hint.trackIndex === trackIndex ? null : hint))
  }

  const onDrop = (event: DragEvent, trackIndex: number): void => {
    event.preventDefault()
    setDropHint(null)
    if (!timeline) return
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const startFrame = Math.max(0, Math.round(snapTo((event.clientX - rect.left) / Math.max(0.01, zoom))))
    const track = timeline.tracks[trackIndex] ?? null

    const files = Array.from(event.dataTransfer.files ?? [])
    if (files.length) {
      void dropFiles(files, track, trackIndex, startFrame, event.ctrlKey)
      return
    }

    const mediaRef = event.dataTransfer.getData('application/x-palmier-media')
    if (!mediaRef) return
    // A spoken-hit row carries the plain id *and* its matched segment; folders read only
    // the id, the timeline prefers the range (`add_clips` `source`, in seconds).
    let source: [number, number] | undefined
    const segment = event.dataTransfer.getData('application/x-palmier-media-segment')
    if (segment) {
      try {
        const parsed = JSON.parse(segment) as { id?: unknown; source?: unknown }
        const range =
          Array.isArray(parsed.source) &&
          parsed.source.length === 2 &&
          parsed.source.every((n) => typeof n === 'number')
            ? (parsed.source as [number, number])
            : undefined
        if (parsed.id === mediaRef && range && range[1] > range[0]) source = range
      } catch {
        // Malformed payload — fall back to dropping the whole asset.
      }
    }
    const entry = snapshot?.manifest.entries.find((e) => e.id === mediaRef)
    // A subtitle tile dropped from the media panel places its cues as captions, exactly
    // like the original's internal drag (`TimelineView`'s `assetsFromDragPayload` split).
    if (entry && (entry.type as string) === 'subtitle') {
      void run('add_captions', { subtitleMediaRef: mediaRef }).then((res) => {
        if (res) useStore.getState().notify(`Added captions from ${entry.name}`)
      })
      return
    }
    const wantsAudio = entry?.type === 'audio'
    const insert = event.ctrlKey
    void placeWithSettingsCheck([mediaRef], async () => {
      // Ctrl-held drop - `placeDroppedAssets(ripple: true)` -> `rippleInsertClips`.
      // The gap opens on the target and every sync-locked track in one undo.
      if (insert) {
        const at = rippleTrackIndex(!!wantsAudio, track, trackIndex)
        if (at !== -1) {
          const clip: Record<string, unknown> = { mediaRef }
          if (source) clip.source = source
          await run('insert_clips', { trackIndex: at, atFrame: startFrame, entries: [clip] })
          return
        }
      }
      await run('add_clips', clipArgs(mediaRef, !!wantsAudio, track, trackIndex, startFrame, source))
    })
  }

  /**
   * `TimelineHeaderView`'s ◆ — audio stamps a volume keyframe at the playhead
   * (`toggleVolumeKeyframe(on:)`), a visual track flips `keyframeLaneState`, and a track
   * with nothing to animate gets no icon at all.
   */
  const keyframeButton = (track: Track, openLanes: AnimatableProperty[]): TrackKeyframeButton => {
    const hidden: TrackKeyframeButton = { show: false, active: false, title: '', onToggle: null }
    if (track.type === 'audio') {
      if (!track.clips.some((clip) => supportsKeyframes(clip, 'volume'))) return hidden
      const target = laneTarget(track, 'volume', playhead)
      const on = target ? hasKeyframeAt(target, 'volume', playhead) : false
      return {
        show: true,
        active: on,
        title: target ? (on ? t('Delete volume keyframe') : t('Add volume keyframe')) : t('Move playhead inside the clip'),
        onToggle: target
          ? () => {
              select([target.id])
              const rows = on
                ? removeRow(target, 'volume', playhead)
                : upsertRow(target, 'volume', playhead, valueAt(target, 'volume', playhead))
              void run('set_keyframes', {
                clipId: target.id,
                property: toolProperty('volume'),
                keyframes: rows
              })
            }
          : null
      }
    }
    if (!lanesForTrack(track).length) return hidden
    return {
      show: true,
      active: openLanes.length > 0,
      title: openLanes.length > 0 ? t('Hide keyframe lanes') : t('Show keyframe lanes'),
      onToggle: () => toggleKeyframeLane(track.id)
    }
  }

  const onLanePointer = (event: ReactMouseEvent, trackIndex: number): void => {
    if (event.button !== 0) return
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const frame = snapTo((event.clientX - rect.left) / Math.max(0.01, zoom))
    setPlayhead(frame)
    if (!event.altKey) select([])
    void trackIndex
  }

  const onRulerPointer = (event: ReactMouseEvent): void => {
    if (event.button !== 0) return
    // Defensive: a previous press that lost its mouse-up still owns listeners.
    rulerScrubRef.current?.up()
    const el = event.currentTarget as HTMLElement
    const rect = el.getBoundingClientRect()
    // `EditorViewModel.seekToFrame` clamps to the timeline's reach — same last frame
    // the preview strip and the playback clock stop at.
    const maxFrame = Math.max(0, totalFrames - 1)
    const frameAt = (clientX: number): number =>
      Math.min(maxFrame, Math.max(0, Math.round((clientX - rect.left) / Math.max(0.01, zoom))))
    const frame = frameAt(event.clientX)

    // `timelineRangeEdgeHit` — within 8 px of a selected range's start/end, the ruler
    // press drags that edge instead of scrubbing. The opposite edge stays anchored.
    const normalized = rangeSel
      ? {
          startFrame: Math.min(rangeSel.startFrame, rangeSel.endFrame),
          endFrame: Math.max(rangeSel.startFrame, rangeSel.endFrame)
        }
      : null
    const validRange = normalized && normalized.endFrame > normalized.startFrame ? normalized : null
    let edge: 'start' | 'end' | null = null
    if (validRange) {
      const startDistance = Math.abs(event.clientX - (rect.left + validRange.startFrame * zoom))
      const endDistance = Math.abs(event.clientX - (rect.left + validRange.endFrame * zoom))
      if (Math.min(startDistance, endDistance) <= 8) edge = startDistance <= endDistance ? 'start' : 'end'
    }

    // `beginTimelineRangeSelection` / `beginTimelineRangeEdgeDrag` — a Shift press or an
    // edge grab becomes a live range drag; neither seeks the playhead.
    if (edge || event.shiftKey) {
      const anchorFrame = edge === 'start' ? validRange!.endFrame : edge === 'end' ? validRange!.startFrame : frame
      useStore.getState().select([])
      setRangeSel({ startFrame: anchorFrame, endFrame: frame })
      const move = (e: MouseEvent): void => {
        setRangeSel({ startFrame: anchorFrame, endFrame: frameAt(e.clientX) })
      }
      // `finishTimelineRangeDrag` — `keepValidTimelineRangeOrClear`: a zero-width drag
      // (a plain Shift-click) leaves no range at all.
      const up = (): void => {
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', up)
        const r = useStore.getState().rangeSel
        if (!r) return
        const lo = Math.min(r.startFrame, r.endFrame)
        const hi = Math.max(r.startFrame, r.endFrame)
        setRangeSel(hi > lo ? { startFrame: lo, endFrame: hi } : null)
      }
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
      return
    }

    // `TimelineInputController.mouseDown` over the ruler: drop the marker selection,
    // then `beginPlayheadScrub` — remember whether the clock ran, pause, `isScrubbing`,
    // seek. This is this build's `.interactiveScrub`: every move below is a grain.
    useStore.setState({ markerSel: [] })
    const s = useStore.getState()
    const wasPlaying = s.playing
    if (wasPlaying) s.setPlaying(false)
    s.setScrubbing(true)
    setPlayhead(frame)
    const lanes = lanesRef.current
    if (lanes) {
      const x = frame * zoom
      if (x < lanes.scrollLeft) lanes.scrollLeft = x
      else if (x > lanes.scrollLeft + lanes.clientWidth - 80) lanes.scrollLeft = x - lanes.clientWidth + 80
    }
    /** `continuePlayheadScrub` — frame from the ruler's own box on every move. */
    const move = (e: MouseEvent): void => {
      const rd = rulerScrubRef.current
      if (!rd) return
      const r = rd.ruler.getBoundingClientRect()
      if (r.width <= 0) return
      const f = Math.min(maxFrame, Math.max(0, Math.round((e.clientX - r.left) / Math.max(0.01, zoom))))
      const st = useStore.getState()
      if (f !== st.playhead) st.setPlayhead(f)
    }
    /** `finishPlayheadScrub` — release `isScrubbing` (stops the grains), resume. */
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      const rd = rulerScrubRef.current
      rulerScrubRef.current = null
      const st = useStore.getState()
      st.setScrubbing(false)
      if (rd?.wasPlaying) st.setPlaying(true)
    }
    rulerScrubRef.current = { wasPlaying, ruler: el, move, up }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  if (!timeline) return <div className="timeline" />

  // `validSelectedTimelineRange` — normalized and strictly positive; a zero-width drag
  // paints nothing, exactly like the original.
  const shownRange = rangeSel
    ? {
        startFrame: Math.min(rangeSel.startFrame, rangeSel.endFrame),
        endFrame: Math.max(rangeSel.startFrame, rangeSel.endFrame)
      }
    : null
  const validRange = shownRange && shownRange.endFrame > shownRange.startFrame ? shownRange : null

  const ticks: number[] = []
  for (let f = 0; f <= totalFrames + frameStep; f += frameStep) ticks.push(f)

  /**
   * `displayedTimelineMarkers(preview:)` — the open editor's draft and an in-flight
   * drag are drawn live; the document only changes on commit.
   */
  const displayedMarkers: TimelineMarker[] = [...timeline.markers]
    .map((m): TimelineMarker => {
      if (markerDraft && markerDraft.id === m.id) return markerDraft
      const d = markerDrag && markerDrag.markerId === m.id ? markerDrag : null
      if (!d || d.delta === 0) return m
      return d.adjustsDuration
        ? { ...m, durationFrames: Math.max(0, d.origDuration + d.delta) }
        : { ...m, startFrame: Math.max(0, d.origStart + d.delta) }
    })
    .sort((a, b) => a.startFrame - b.startFrame || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  /** The marker whose editor popover is open — absent while none is. */
  const editingMarker = markerEditorId
    ? timeline.markers.find((m) => m.id === markerEditorId) ?? null
    : null

  /** `TimelineMarkerRenderer.markerRect` + the ±3px `hitSlop`. */
  const markerBox = (m: TimelineMarker): { left: number; width: number } => {
    const startX = m.startFrame * zoom - FLAG_W / 2
    if (m.durationFrames > 0) {
      const endX = (m.startFrame + m.durationFrames) * zoom - FLAG_W / 2
      return { left: startX - HIT_SLOP, width: endX + FLAG_W + HIT_SLOP - (startX - HIT_SLOP) }
    }
    return { left: startX - HIT_SLOP, width: FLAG_W + HIT_SLOP * 2 }
  }

  const renderMarker = (m: TimelineMarker): JSX.Element => {
    const selected = markerSel.includes(m.id)
    const hex = rgbaToHex(m.color)
    const stroke = selected ? '#ffffff' : '#000000'
    const strokeWidth = selected ? 1.5 : 1
    const box = markerBox(m)
    const startLocal = HIT_SLOP // where the flag's own rect begins inside the hit box
    const isRange = m.durationFrames > 0
    const endLocal = isRange ? (m.startFrame + m.durationFrames) * zoom - FLAG_W / 2 - box.left : 0
    return (
      <span
        key={m.id}
        className={`tl-marker${selected ? ' selected' : ''}${markerEditorId === m.id ? ' editing' : ''}`}
        style={{ left: box.left, width: box.width }}
        title={m.name}
        onMouseDown={(e) => beginMarkerDrag(e, m, e.detail)}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <svg width={box.width} height={FLAG_H} viewBox={`0 0 ${box.width} ${FLAG_H}`}>
          {isRange && (
            <rect
              x={startLocal + FLAG_W / 2}
              y={0}
              width={Math.max(0, endLocal + FLAG_W / 2 - (startLocal + FLAG_W / 2))}
              height={RANGE_BAR_H}
              fill={hex}
              fillOpacity={0.55}
              stroke={stroke}
              strokeWidth={strokeWidth}
            />
          )}
          {/* start half-flag (or the whole flag for a point marker) */}
          <polygon
            points={
              isRange
                ? `${startLocal},0 ${startLocal + FLAG_W / 2},0 ${startLocal + FLAG_W / 2},${FLAG_H} ${startLocal},${FLAG_H - FLAG_W / 2}`
                : `${startLocal},0 ${startLocal + FLAG_W},0 ${startLocal + FLAG_W},${FLAG_H - FLAG_W / 2} ${startLocal + FLAG_W / 2},${FLAG_H} ${startLocal},${FLAG_H - FLAG_W / 2}`
            }
            fill={hex}
            stroke={stroke}
            strokeWidth={strokeWidth}
            strokeLinejoin="round"
          />
          {/* end half-flag of a range marker */}
          {isRange && (
            <polygon
              points={`${endLocal + FLAG_W / 2},0 ${endLocal + FLAG_W},0 ${endLocal + FLAG_W},${FLAG_H - FLAG_W / 2} ${endLocal + FLAG_W / 2},${FLAG_H}`}
              fill={hex}
              stroke={stroke}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
            />
          )}
        </svg>
        <span className="tl-marker-label">{m.name}</span>
      </span>
    )
  }

  return (
    <div className="timeline">
      <div className="tl-actions">
        <button
          className="btn"
          onClick={() => {
            if (splitAtPlayhead()) useStore.getState().notify(t('Split at playhead'))
          }}
          disabled={!selection.length}
        >
          {t('Split')}
        </button>
        <button
          className="btn danger"
          onClick={() => {
            if (!selection.length) return
            void run('remove_clips', { clipIds: [...selection] })
          }}
          disabled={!selection.length}
        >
          {t('Delete')}
        </button>
        <div className="spacer" />
        <span className="tl-hint">{t('Drag media from the library onto a lane')}</span>
      </div>

      {/* The meter docks to the right of the lanes — `TimelinePaneView`'s
          `HStack { TimelineContainerView; AudioMeterView }`. */}
      <div className="tl-body">
      <div
        className="tl-scroll"
        ref={lanesRef}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onMouseLeave={onLeave}
        // `timelineScrollOffsetX` — every wheel/scrollbar move updates the per-timeline
        // stash, which the switch and the saved project file both read.
        onScroll={(e) => setScrollX(e.currentTarget.scrollLeft)}
        // Tool feedback rides on the container: Razor cuts where you click, Trim slips.
        style={toolMode === 'pointer' ? undefined : { cursor: toolMode === 'razor' ? 'crosshair' : 'ew-resize' }}
      >
        <div className="tl-inner" ref={innerRef} style={{ width: headWidth + contentWidth }}>
          <div className="tl-row tl-ruler-row">
            <div className="tl-head tl-ruler-head" />
            <div className="tl-ruler" style={{ width: contentWidth }} onMouseDown={onRulerPointer}>
              {/* `drawTimelineRangeSelectionRulerFill` + `…Edges`: primary at soft alpha
                  across the ruler, accent edges on both ends. */}
              {validRange && (
                <>
                  <div
                    className="tl-range-ruler"
                    style={{
                      left: validRange.startFrame * zoom,
                      width: (validRange.endFrame - validRange.startFrame) * zoom
                    }}
                  />
                  <div className="tl-range-edge" style={{ left: validRange.startFrame * zoom }} />
                  <div className="tl-range-edge" style={{ left: validRange.endFrame * zoom }} />
                </>
              )}
              {ticks.map((f) => (
                <span key={f} className="tl-tick" style={{ left: f * zoom }}>
                  <i />
                  {f % frameStep === 0 ? `${(f / (timeline.fps || 30)).toFixed(f % (timeline.fps || 30) ? 1 : 0)}s` : ''}
                </span>
              ))}
              {displayedMarkers.map((m) => renderMarker(m))}
            </div>
          </div>

          {/* `drawTimelineRangeSelectionTrackFill` — primary at hint alpha behind the
              lanes (rows paint over it; clips paint over the rows), so the wash tints
              empty track space without touching clip pixels. */}
          {validRange && (
            <div
              className="tl-range-lanes"
              style={{
                left: headWidth + validRange.startFrame * zoom,
                width: (validRange.endFrame - validRange.startFrame) * zoom,
                top: RULER_HEIGHT,
                bottom: 0
              }}
            />
          )}

          {order.map((track, trackIndex) => (
            <Fragment key={track.id}>
              <TrackRow
                track={track}
                trackIndex={trackIndex}
                height={heights[trackIndex]}
                timeline={timeline}
                zoom={zoom}
                selection={selection}
                drag={drag}
                nameOf={nameOf}
                onBeginDrag={beginDrag}
                onDrop={onDrop}
                onLaneOver={onLaneOver}
                onLaneLeave={onLaneLeave}
                rippleHintFrame={dropHint?.trackIndex === trackIndex ? dropHint.frame : null}
                onLanePointer={onLanePointer}
                onClipMenu={openClipMenu}
                onLaneMenu={openLaneMenu}
                onHeaderGesture={onHeaderGesture}
                run={run}
                kf={keyframeButton(track, laneProps[trackIndex])}
                offsets={linkOffsets}
              />
              {/* `TimelineGeometry` adds `laneProperties.count * laneHeight` under the row. */}
              {laneProps[trackIndex].map((property) => (
                <LaneRow
                  key={`${track.id}:${property}`}
                  track={track}
                  property={property}
                  timeline={timeline}
                  zoom={zoom}
                  playhead={playhead}
                  selection={selection}
                  contentWidth={contentWidth}
                  run={run}
                  select={select}
                  setPlayhead={setPlayhead}
                />
              ))}
            </Fragment>
          ))}

          {/* `TimelineHeaderView.draw` / `TimelineView.draw` — the same 2px line where the
              audio zone starts, floating over the boundary instead of adding to it. */}
          {firstAudio > 0 && firstAudio < order.length && (
            <div className="tl-zone" style={{ top: RULER_HEIGHT + tops[firstAudio] - 1 }} />
          )}

          <div className="tl-playhead" style={{ left: headWidth + playhead * zoom }}>
            <span className="tl-playhead-cap" />
          </div>

          {razorFrame !== null && (
            <div className="tl-razor" style={{ left: headWidth + razorFrame * zoom }} />
          )}
        </div>
      </div>
      <AudioMeter />
      </div>

      {menu && <TimelineContextMenu menu={menu} timeline={timeline} onClose={() => setMenu(null)} />}

      {editingMarker && (
        <MarkerEditor
          marker={editingMarker}
          fps={timeline.fps || 30}
          onPreview={(draft) => setMarkerDraft(draft)}
          onApply={(draft) => {
            const args: Record<string, unknown> = { action: 'update', markerId: draft.id }
            if (draft.name !== editingMarker.name) args.name = draft.name
            if (draft.startFrame !== editingMarker.startFrame) args.startFrame = draft.startFrame
            if (draft.durationFrames !== editingMarker.durationFrames) args.durationFrames = draft.durationFrames
            if (rgbaToHex(draft.color) !== rgbaToHex(editingMarker.color)) args.color = rgbaToHex(draft.color)
            if (draft.comment !== editingMarker.comment) args.comment = draft.comment
            if (draft.status !== editingMarker.status) args.status = draft.status
            const changed = Object.keys(args).length > 1
            const finish = (): void => {
              setMarkerDraft(null)
              setMarkerEditor(null)
              setMarkerSel([])
            }
            if (!changed) {
              finish()
              return
            }
            void run('manage_markers', args).then((res) => {
              if (res) finish()
            })
          }}
          onRemove={() => {
            const id = editingMarker.id
            const finish = (): void => {
              setMarkerDraft(null)
              setMarkerEditor(null)
              setMarkerSel([])
            }
            void run('manage_markers', { action: 'delete', markerId: id }).then((res) => {
              if (res) finish()
            })
          }}
          onDismiss={() => {
            setMarkerDraft(null)
            setMarkerEditor(null)
          }}
        />
      )}
    </div>
  )
}

/** What the header's ◆ does for one track — Swift draws no icon at all when `show` is false. */
interface TrackKeyframeButton {
  show: boolean
  active: boolean
  title: string
  onToggle: (() => void) | null
}

interface LaneRowProps {
  track: Track
  property: AnimatableProperty
  timeline: Timeline
  zoom: number
  playhead: number
  selection: string[]
  contentWidth: number
  run: (name: string, args?: Record<string, unknown>) => Promise<unknown>
  select: (ids: string[]) => void
  setPlayhead: (frame: number) => void
}

/**
 * One keyframe lane: the header cell `TimelineKeyframeLaneHeaderControl` lays into the
 * header column (timecode strip, label, live value, `KeyframeControlStrip`) plus the body
 * `TimelineView` paints — a segment per clip, one amber diamond per keyframe.
 *
 * Pointer rules come from `TimelineInputController.mouseDown`'s `.keyframeLane` branch:
 * a diamond seeks, selects its clip and starts a drag, while empty space seeks and
 * selects whatever clip the frame lands in. The drag commits one `set_keyframes`, so
 * moving a keyframe is one undo step like any other edit.
 */
function LaneRow(props: LaneRowProps): JSX.Element {
  const { track, property, timeline, zoom, playhead, selection, contentWidth, run, select, setPlayhead } = props
  const bodyRef = useRef<HTMLDivElement>(null)
  /** The diamond under the pointer — `grab` keeps its offset, so it doesn't jump to the cursor. */
  const dragRef = useRef<{ clip: Clip; from: number; grab: number } | null>(null)
  const [move, setMove] = useState<{ clipId: string; from: number; to: number } | null>(null)

  const target = laneTarget(track, property, playhead)
  const targets = laneNavTargets(track, property)
  const { prev, next } = navAround(targets, playhead)
  const onKeyframe = target ? hasKeyframeAt(target, property, playhead) : false

  /** `TimelineKeyframeLaneHeaderControl.navigate(to:)` — select the clip, then seek. */
  const seek = (destination: { clipId: string; frame: number } | null): void => {
    if (!destination) return
    setPlayhead(destination.frame)
    select([destination.clipId])
  }

  const toggle = (): void => {
    if (!target) return
    const rows = onKeyframe
      ? removeRow(target, property, playhead)
      : upsertRow(target, property, playhead, valueAt(target, property, playhead))
    void run('set_keyframes', { clipId: target.id, property: toolProperty(property), keyframes: rows })
  }

  /** `geometry.frameAt(x:)` — a lane reads raw frames, with no SnapEngine on a diamond. */
  const frameAt = (clientX: number): number => {
    const rect = bodyRef.current?.getBoundingClientRect()
    if (!rect) return 0
    return Math.max(0, Math.round((clientX - rect.left) / Math.max(0.01, zoom)))
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const at = frameAt(event.clientX)
    const hit = (event.target as HTMLElement).closest('.tl-kf') as HTMLElement | null
    if (!hit) {
      setPlayhead(at)
      const clip = laneTarget(track, property, at)
      if (clip) select([clip.id])
      return
    }
    const clipId = hit.dataset.clip ?? ''
    const frame = Number(hit.dataset.frame)
    const clip = track.clips.find((c) => c.id === clipId)
    if (!clip || !Number.isFinite(frame)) return
    setPlayhead(frame)
    select([clip.id])
    dragRef.current = { clip, from: frame, grab: at }
    setMove({ clipId, from: frame, to: frame })
    // Capture keeps the drag alive outside the body. A real pointer always resolves;
    // a synthetic one (the staging probe dispatches `pointerdown` by hand) has no active
    // pointer id to claim, and the spec makes that a DOMException worth swallowing.
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* synthetic event — pointer capture simply doesn't apply */
    }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const state = dragRef.current
    if (!state) return
    const lo = state.clip.startFrame
    const hi = Math.max(lo, clipEnd(state.clip) - 1)
    const to = clamp(state.from + (frameAt(event.clientX) - state.grab), lo, hi)
    setMove((cur) => (cur ? (cur.to === to ? cur : { ...cur, to }) : { clipId: state.clip.id, from: state.from, to }))
  }

  const onPointerUp = (): void => {
    const state = dragRef.current
    dragRef.current = null
    const to = move?.to ?? null
    setMove(null)
    if (!state || to === null || to === state.from) return
    void run('set_keyframes', {
      clipId: state.clip.id,
      property: toolProperty(property),
      keyframes: moveRow(state.clip, property, state.from, to)
    })
  }

  const onPointerCancel = (): void => {
    dragRef.current = null
    setMove(null)
  }

  return (
    <div className="tl-row tl-lane-row" style={{ height: LANE_HEIGHT }}>
      <div className="tl-head tl-lane-head">
        {/* `TimelineKeyframeLaneHeaderControl`'s overlay strip — timecode amber, not the track's. */}
        <span className="tl-strip tl-lane-strip" />
        <span className="tl-lane-name" title={PROPERTY_LABEL[property]}>
          {PROPERTY_LABEL[property]}
        </span>
        <span
          className="tl-lane-value"
          title={
            target
              ? formatValue(property, valueAt(target, property, playhead), timeline)
              : t('Move playhead inside the clip')
          }
        >
          {target ? formatValue(property, valueAt(target, property, playhead), timeline) : '—'}
        </span>
        <KeyframeStrip
          className="tl-lane-buttons"
          onPrev={prev ? () => seek(prev) : null}
          onNext={next ? () => seek(next) : null}
          onToggle={target ? toggle : null}
          isOnKeyframe={onKeyframe}
          hasKeyframes={target ? hasActiveKeyframes(target, property) : false}
          unavailableHelp={t('Move playhead inside the clip')}
        />
      </div>
      <div
        className="tl-lane-body"
        ref={bodyRef}
        style={{ width: contentWidth }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        {track.clips.map((clip) => (
          <span
            key={clip.id}
            className={`tl-lane-seg${supportsKeyframes(clip, property) ? '' : ' is-off'}${
              selection.includes(clip.id) ? ' is-selected' : ''
            }`}
            style={{ left: clip.startFrame * zoom, width: clip.durationFrames * zoom }}
          />
        ))}
        {track.clips.flatMap((clip) =>
          supportsKeyframes(clip, property)
            ? keyframeFrames(clip, property)
                .filter((frame) => frame >= clip.startFrame && frame < clipEnd(clip))
                .map((frame) => {
                  const dragged = move?.clipId === clip.id && move.from === frame
                  const at = dragged && move ? move.to : frame
                  return (
                    <span
                      key={`${clip.id}:${frame}`}
                      className={`tl-kf${dragged ? ' is-dragging' : ''}`}
                      data-clip={clip.id}
                      data-frame={frame}
                      title={`${PROPERTY_LABEL[property]} · frame ${frame - clip.startFrame}`}
                      style={{ left: at * zoom }}
                    />
                  )
                })
            : []
        )}
      </div>
    </div>
  )
}

interface TrackRowProps {
  track: Track
  trackIndex: number
  /** This row's live height — `displayHeight`, overridden while its edge is dragged. */
  height: number
  timeline: Timeline
  zoom: number
  selection: string[]
  drag: DragState | null
  nameOf: (clip: Clip) => string
  onBeginDrag: (event: ReactMouseEvent, kind: DragState['kind'], clip: Clip, trackIndex: number) => void
  onDrop: (event: DragEvent, trackIndex: number) => void
  onLaneOver: (event: DragEvent, trackIndex: number) => void
  onLaneLeave: (event: DragEvent, trackIndex: number) => void
  /** Frame the Ctrl-drop's "Ripple Insert" badge sits on, for this lane only. */
  rippleHintFrame: number | null
  onLanePointer: (event: ReactMouseEvent, trackIndex: number) => void
  onClipMenu: (event: ReactMouseEvent, clip: Clip, trackIndex: number) => void
  onLaneMenu: (event: ReactMouseEvent, trackIndex: number) => void
  /** `TimelineHeaderView` pointer-down: the column width, this row's edge, or the grip. */
  onHeaderGesture: (event: ReactMouseEvent, kind: 'head' | 'height' | 'reorder', trackId?: string) => void
  run: (name: string, args?: Record<string, unknown>) => Promise<unknown>
  /** The header's ◆ — built by `TimelinePanel` the way `TimelineHeaderView.draw` picks its icon. */
  kf: TrackKeyframeButton
  /** `linkGroupOffsets(timeline:multicamGroups:)` — the out-of-sync badge, computed once in `TimelinePanel`. */
  offsets: Map<string, number>
}

function TrackRow(props: TrackRowProps): JSX.Element {
  const {
    track, trackIndex, height, timeline, zoom, selection, drag, nameOf,
    onBeginDrag, onDrop, onLaneOver, onLaneLeave, rippleHintFrame,
    onLanePointer, onClipMenu, onLaneMenu, onHeaderGesture, run, kf, offsets
  } = props

  // `TimelineHeaderView`'s inline rename: double-click the label, Enter/Tab/blur commits,
  // Escape restores the old name (nothing has been sent until it commits).
  const [draft, setDraft] = useState<string | null>(null)
  // Closing the editor unmounts a focused input, which can raise its own blur; swallow
  // that one so a rename never fires twice (the next double-click resets the flag).
  const closing = useRef(false)
  const fallback = `${track.type === 'audio' ? 'A' : 'V'}${trackIndex + 1}`
  const label = track.name || fallback
  const closeRename = (): void => {
    closing.current = true
    setDraft(null)
  }
  const commitName = (): void => {
    const value = draft
    closeRename()
    if (value === null || value === label) return
    void run('manage_tracks', { set: [{ trackId: track.id, name: value }] })
  }

  return (
    <div className="tl-row" style={{ height }}>
      <div className="tl-head">
        {/* `TimelineHeaderView`'s colour strip — 3px of the track's zone colour at x=0. */}
        <span className="tl-strip" style={{ background: TRACK_STRIP[track.type] ?? TRACK_STRIP.video }} />
        <span
          className="tl-grip"
          title={t('Reorder track')}
          onMouseDown={(e) => onHeaderGesture(e, 'reorder', track.id)}
        >
          ≡
        </span>
        {draft !== null ? (
          <input
            className="tl-rename"
            autoFocus
            value={draft}
            aria-label={t('Track name')}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              if (closing.current) {
                closing.current = false
                return
              }
              commitName()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault()
                commitName()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                closeRename()
              }
            }}
          />
        ) : (
          <span
            className="tl-track-name"
            title={track.name || (track.type === 'audio' ? t('Audio') : t('Video'))}
            onDoubleClick={() => {
              closing.current = false
              setDraft(label)
            }}
          >
            {label}
          </span>
        )}
        <span className="tl-track-actions">
          {/* `TimelineHeaderView`'s ◆: audio stamps a volume keyframe under the playhead,
              a visual track opens its lanes, and a track that can do neither draws no
              icon at all (Swift: `drawToggleIcon` is only called in those two cases). */}
          {kf.show && (
            <button
              className={`icon${kf.active ? ' is-on' : ''}`}
              title={kf.title}
              disabled={!kf.onToggle}
              onClick={() => kf.onToggle?.()}
            >
              ◆
            </button>
          )}
          {/* Sync lock: a multicam track refuses to unlock — `manage_tracks` rejects it and
              the rejection lands in the toast, the way the original beeps and toasts. */}
          <button
            className="icon"
            title={track.syncLocked ? t('Sync Lock On — click to unlock') : t('Sync Lock Off — click to lock')}
            onClick={() => void run('manage_tracks', { set: [{ trackId: track.id, syncLocked: !track.syncLocked }] })}
          >
            {track.syncLocked ? '🔗' : '⛓'}
          </button>
          <button
            className="icon"
            title={track.type === 'audio' ? (track.muted ? t('Unmute') : t('Mute')) : track.hidden ? t('Show') : t('Hide')}
            onClick={() =>
              void run('manage_tracks', {
                set: [{ trackId: track.id, ...(track.type === 'audio' ? { muted: !track.muted } : { hidden: !track.hidden }) }]
              })
            }
          >
            {track.type === 'audio' ? (track.muted ? '🔇' : '🔊') : track.hidden ? '🚫' : '👁'}
          </button>
        </span>
        {/* `TimelineHeaderResizeHandleView` — in the original this 8px handle straddles the
            boundary, where clips win the hit test; here it sits wholly inside the column so a
            clip's left trim handle keeps its own edge. */}
        <span
          className="tl-head-width"
          title={t('Drag to resize the header column')}
          onMouseDown={(e) => onHeaderGesture(e, 'head')}
        />
        {/* `hitTestResizeHandle` — a 6px strip straddling the row's bottom edge. */}
        <span
          className="tl-head-height"
          title={t('Drag to resize this track')}
          onMouseDown={(e) => onHeaderGesture(e, 'height', track.id)}
        />
      </div>
      <div
        className={`tl-lane ${track.hidden ? 'is-hidden' : ''}`}
        style={{ width: '100%' }}
        onMouseDown={(e) => onLanePointer(e, trackIndex)}
        onContextMenu={(e) => onLaneMenu(e, trackIndex)}
        onDragOver={(e) => onLaneOver(e, trackIndex)}
        onDragLeave={(e) => onLaneLeave(e, trackIndex)}
        onDrop={(e) => onDrop(e, trackIndex)}
      >
        {/* `drawRippleInsertIndicator` + `drawRippleInsertBadge` - the snapped cut
            line and its label while Command/Ctrl is held over this lane. */}
        {rippleHintFrame !== null && (
          <div className="tl-ripple-insert" style={{ left: rippleHintFrame * zoom }}>
            <span className="tl-ripple-badge">{t('Ripple Insert')}</span>
          </div>
        )}
        {drag?.kind === 'move' && drag.duplicate &&
          drag.origTrackIndex + drag.deltaTrack === trackIndex && (() => {
            // `isDuplicate ? 1.0 : 0.3` - the original stays at full strength and a
            // ghost shows where the clone will land.
            const source = timeline.tracks[drag.origTrackIndex]?.clips.find((c) => c.id === drag.clipId)
            if (!source) return null
            const ghostStart = Math.max(0, drag.origStart + drag.delta)
            return (
              <div
                className={`tl-clip tl-clone-ghost type-${source.mediaType}`}
                style={{
                  left: ghostStart * zoom,
                  width: Math.max(4, drag.origDuration * zoom - 1)
                }}
              >
                {drag.origDuration * zoom >= 56 && (
                  <span className="tl-clip-label">{nameOf(source)}</span>
                )}
              </div>
            )
          })()}
        {track.clips.map((clip) => {
          const isDragging = drag?.clipId === clip.id
          let start = clip.startFrame
          let duration = clip.durationFrames
          if (isDragging && drag) {
            if (drag.kind === 'move' && !drag.duplicate) start = drag.origStart + drag.delta
            if (drag.kind === 'trim-end') duration = Math.max(1, drag.origDuration + drag.delta)
            if (drag.kind === 'trim-start') {
              const shift = Math.max(-Math.floor(drag.origTrimStart / drag.speed), Math.min(drag.origDuration - 1, drag.delta))
              start = drag.origStart + shift
              duration = Math.max(1, drag.origDuration - shift)
            }
          }
          const selected = selection.includes(clip.id)
          const clipWidth = Math.max(4, duration * zoom - 1)
          const fps = timeline.fps || 30
          const offset = offsets.get(clip.id)
          return (
            <div
              key={clip.id}
              className={`tl-clip type-${clip.mediaType} ${selected ? 'is-selected' : ''} ${
                drag?.kind === 'slip' && drag.clipId === clip.id ? 'is-slipping' : ''
              } ${
                drag?.kind === 'move' && drag.duplicate && drag.clipId === clip.id ? 'is-duplicate-source' : ''
              }`}
              style={{ left: start * zoom, width: clipWidth }}
              data-clip={clip.id}
              data-start={clip.startFrame}
              onMouseDown={(e) => onBeginDrag(e, 'move', clip, trackIndex)}
              onContextMenu={(e) => onClipMenu(e, clip, trackIndex)}
              title={nameOf(clip)}
            >
              {/* Body content under the label bar — `ClipRenderer.draw`'s layout zones:
                  filmstrip, tiles or waveform (null below the 8px compact threshold). */}
              <ClipVisual clip={clip} fps={fps} width={clipWidth} />
              <span
                className="tl-handle left"
                onMouseDown={(e) => onBeginDrag(e, 'trim-start', clip, trackIndex)}
              />
              {/* `drawLabelBar` — name + duration timecode, gated at 56px (32px selected). */}
              {showsClipLabel(clipWidth, selected) && (
                <span className="tl-clip-label">
                  {nameOf(clip)}
                  {'  '}
                  {clipDurationText(duration, fps)}
                </span>
              )}
              {drag?.kind === 'slip' && drag.clipId === clip.id && drag.delta !== 0 && (
                // No two-up viewer preview in this build yet (see README) — the drag
                // reports its own frame count so a slip is never a blind gesture.
                <span className="tl-slip-badge">{drag.delta > 0 ? `+${drag.delta}` : drag.delta}f</span>
              )}
              {/* `drawOffsetBadge` — top-right red pill on out-of-sync linked clips. */}
              {offset !== undefined && clipWidth >= CLIP_DETAIL_MIN_WIDTH && (
                <span className="tl-offset-badge">{offset > 0 ? `+${offset}` : offset}</span>
              )}
              <span
                className="tl-handle right"
                onMouseDown={(e) => onBeginDrag(e, 'trim-end', clip, trackIndex)}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}
