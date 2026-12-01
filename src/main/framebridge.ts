/**
 * Frame bridge — the main process asks the renderer to composite timeline frames.
 * The renderer owns media decoding (HTML5 video + canvas), so frame capture for
 * `inspect_timeline`, `inspect_color` and `capture_frame` round-trips through it,
 * exactly as the original app requires an open window to render.
 */
import { BrowserWindow } from 'electron'
import type { TextLayerResult } from '@shared/api'

interface Pending {
  resolve: (dataUrl: string) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export interface TextLayerReply {
  dataUrl: string
  width: number
  height: number
  warped?: { x: number; y: number; w: number; h: number }
}

interface TextPending {
  resolve: (reply: TextLayerReply) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const pending = new Map<string, Pending>()
const textPending = new Map<string, TextPending>()
const readyRenderers = new Set<number>()
let seq = 0
let textSeq = 0

/** The editor App calls this on mount; Home/help windows never answer frame requests. */
export function markRendererReady(webContentsId: number): void {
  readyRenderers.add(webContentsId)
}

export function hasRenderer(): boolean {
  for (const id of [...readyRenderers]) {
    const alive = BrowserWindow.getAllWindows().some(
      (w) => !w.isDestroyed() && !w.webContents.isDestroyed() && w.webContents.id === id
    )
    if (alive) return true
    readyRenderers.delete(id)
  }
  return false
}

function liveWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
}

export function handleFrameResult(payload: { requestId: string; dataUrl?: string; error?: string }): void {
  const entry = pending.get(payload.requestId)
  if (!entry) {
    console.warn(`[frame] result for unknown request ${payload.requestId}`)
    return
  }
  pending.delete(payload.requestId)
  clearTimeout(entry.timer)
  console.log(`[frame] ${payload.requestId} → ${payload.error ? `error: ${payload.error}` : `${payload.dataUrl?.length ?? 0} bytes`}`)
  if (payload.dataUrl) entry.resolve(payload.dataUrl)
  else entry.reject(new Error(payload.error ?? 'frame render failed'))
}

export function handleTextLayerResult(payload: TextLayerResult): void {
  const entry = textPending.get(payload.requestId)
  if (!entry) {
    console.warn(`[text-layer] result for unknown request ${payload.requestId}`)
    return
  }
  textPending.delete(payload.requestId)
  clearTimeout(entry.timer)
  if (payload.dataUrl && payload.width && payload.height) {
    console.log(`[text-layer] ${payload.requestId} → ${payload.width}x${payload.height} ${payload.dataUrl.length} bytes${payload.warped ? ' (tilt-warped)' : ''}`)
    entry.resolve({
      dataUrl: payload.dataUrl,
      width: payload.width,
      height: payload.height,
      ...(payload.warped ? { warped: payload.warped } : {})
    })
  } else {
    entry.reject(new Error(payload.error ?? 'text layer render failed'))
  }
}

/**
 * Ask the editor renderer for one text clip's transparent raster. The renderer owns
 * font shaping exactly as the preview does; this is the same round-trip as frame
 * capture, with its own request id so overlapping exports never mix replies.
 */
export function renderTextLayer(options: {
  timelineId: string
  clipId: string
  frame: number
}): Promise<TextLayerReply> {
  const requestId = `tl-${++textSeq}-${Date.now().toString(36)}`
  const payload = { requestId, ...options }
  return new Promise((resolve, reject) => {
    if (!hasRenderer()) {
      reject(new Error('no editor window is open'))
      return
    }
    let retry: NodeJS.Timeout | undefined
    const stopRetrying = (): void => {
      if (retry) clearInterval(retry)
    }
    const resend = (): void => {
      if (!textPending.has(requestId)) return
      for (const w of liveWindows()) w.webContents.send('render:textLayer', payload)
    }
    const timer = setTimeout(() => {
      stopRetrying()
      textPending.delete(requestId)
      console.warn(`[text-layer] ${requestId} TIMED OUT after 30s`)
      reject(new Error('text layer render timed out'))
    }, 30_000)
    textPending.set(requestId, {
      resolve: (reply) => { stopRetrying(); resolve(reply) },
      reject: (err) => { stopRetrying(); reject(err) },
      timer,
    })
    console.log(`[text-layer] ${requestId} ← clip=${options.clipId} frame=${options.frame}`)
    resend()
    if (liveWindows().some((w) => w.webContents.isLoading())) {
      retry = setInterval(resend, 1000)
    }
  })
}

export function renderTimelineFrame(
  options: {
    timelineId: string
    frame: number
    width?: number
    height?: number
    grid?: boolean
    scale?: number
    includeText?: boolean
    /** Render only this clip's layer (graded, cropped) — used by `inspect_color`. */
    clipId?: string
  }
): Promise<string> {
  const requestId = `fr-${++seq}-${Date.now().toString(36)}`
  const payload = { requestId, ...options }
  return new Promise<string>((resolve, reject) => {
    let retry: NodeJS.Timeout | undefined
    const stopRetrying = (): void => {
      if (retry) clearInterval(retry)
    }
    // Broadcast to every live window — several can be alive at once (Home, the
    // editor, the editor ordered out). Only the editor mounts the subscription
    // (App's useFrameBridge); window creation order decides nothing, and
    // sending to just the first window silently timed out whenever Home was
    // created first. The first answer wins: handleFrameResult dedupes by
    // requestId and any later reply warns as unknown without side effects.
    const resend = (): void => {
      if (!pending.has(requestId)) return
      for (const w of liveWindows()) w.webContents.send('render:frame', payload)
    }
    const timer = setTimeout(() => {
      stopRetrying()
      pending.delete(requestId)
      console.warn(`[frame] ${requestId} TIMED OUT after 20s (renderer never answered)`)
      reject(new Error('frame render timed out'))
    }, 20_000)
    pending.set(requestId, {
      resolve: (data) => { stopRetrying(); resolve(data) },
      reject: (err) => { stopRetrying(); reject(err) },
      timer,
    })
    console.log(`[frame] ${requestId} ← frame=${options.frame} clip=${options.clipId ?? '-'} ${options.width ?? ''}`)

    // The renderer subscribes to `render:frame` only once React has mounted, so a
    // send issued while a window is still loading is lost — keep re-broadcasting
    // while any window loads; the list is re-read each time, so an editor window
    // created after the request was made joins in on the next tick.
    resend()
    if (liveWindows().some((w) => w.webContents.isLoading())) {
      retry = setInterval(resend, 1000)
    }
  })
}

export function broadcastDocChange(snapshot: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('doc:changed', snapshot)
  }
}
