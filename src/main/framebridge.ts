/**
 * Frame bridge — the main process asks the renderer to composite timeline frames.
 * The renderer owns media decoding (HTML5 video + canvas), so frame capture for
 * `inspect_timeline`, `inspect_color` and `capture_frame` round-trips through it,
 * exactly as the original app requires an open window to render.
 */
import { BrowserWindow } from 'electron'

interface Pending {
  resolve: (dataUrl: string) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const pending = new Map<string, Pending>()
let seq = 0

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
    const liveWindows = (): BrowserWindow[] =>
      BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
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
