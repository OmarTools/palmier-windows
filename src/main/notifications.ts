/**
 * System notifications — port of `Sources/PalmierPro/App/AppNotifications.swift`.
 *
 * The original posts through `UNUserNotificationCenter` behind
 * `io.palmier.pro.notifications.enabled` (default **on**, no Settings toggle is ported);
 * Electron's `Notification` is the Windows equivalent. Only two kinds are posted:
 * export completion/failure for `agent`-source exports (`ExportQueue.swift` guards
 * `source == .agent`, because the manual Export sheet is already on screen) — generation
 * notifications are not posted, since generation is an honest stub in this port.
 *
 * Clicking an "Export complete" notification reveals the file in Explorer, matching the
 * original's `userInfo["exportPath"]` hand-off.
 */
import { Notification, shell } from 'electron'
import { mt } from './i18n'
import type { ExportJob } from './export/exporter'

const trim = (s: string): string => s.trim()

/**
 * `AppNotifications.exportComplete(name:size:warningCount:)` — the exact wording:
 * `"<name> (WxH) is ready."`, `"<name> exported with 1 warning."`,
 * `"<name> exported with N warnings."`.
 */
export function exportCompleteBody(name: string, size: { width: number; height: number } | undefined, warningCount: number): string {
  let detail = trim(name)
  if (!detail) detail = mt('Export')
  if (size) detail += ` (${Math.round(size.width)}×${Math.round(size.height)})`
  if (warningCount === 1) return `${detail} exported with 1 warning.`
  if (warningCount > 1) return `${detail} exported with ${warningCount} warnings.`
  return `${detail} is ready.`
}

/** `AppNotifications.exportFailed(name:reason:)` — trimmed reason, else `"<name> could not be exported."`. */
export function exportFailedBody(name: string, reason: string): string {
  const trimmedName = trim(name)
  const trimmedReason = trim(reason)
  if (trimmedReason) return trimmedReason
  const displayName = trimmedName || mt('The export')
  return `${displayName} could not be exported.`
}

/** Turns a terminal export job into a notification, or `null` when nothing is posted. */
export function exportNotificationFor(job: ExportJob): { title: string; body: string; revealPath?: string } | null {
  if (job.source !== 'agent') return null
  if (job.status === 'completed') {
    return {
      title: mt('Export complete'),
      body: exportCompleteBody(job.filename, job.outputSize, job.warnings.length),
      revealPath: job.path
    }
  }
  if (job.status === 'failed') {
    return { title: mt('Export failed'), body: exportFailedBody(job.filename, job.error ?? '') }
  }
  return null // canceled: the original posts nothing
}

function show(notification: { title: string; body: string; revealPath?: string }): void {
  try {
    const n = new Notification({ title: notification.title, body: notification.body })
    if (notification.revealPath) {
      const target = notification.revealPath
      n.on('click', () => {
        try {
          shell.showItemInFolder(target)
        } catch {
          /* the file may already be gone — nothing to reveal */
        }
      })
    }
    n.show()
  } catch {
    /* notification delivery failures must never affect the export itself */
  }
}

/** Wire once at startup: posts the system notification for a terminal export job. */
export function notifyExportFinished(job: ExportJob): void {
  const notification = exportNotificationFor(job)
  if (notification) {
    show(notification)
    console.log(`[notify] ${notification.title}: ${notification.body}`)
  } else {
    console.log(
      `[notify] skipped (${job.source}/${job.status}): ` +
      (job.source === 'agent' ? 'no notification for this status' : 'manual export, sheet is on screen')
    )
  }
}
