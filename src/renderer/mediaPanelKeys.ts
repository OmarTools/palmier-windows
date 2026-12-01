/**
 * `EditorWindowController`'s media-panel key set, handed from the window-level shortcut
 * handler (`App.tsx`) to the mounted `MediaBrowser`, which owns the panel's selection.
 *
 * Swift gates these on `focusedPanel == .media`; the port does the same through
 * `useStore.focusedPanel`. The browser registers while it is mounted, so the Media
 * section (and only it) answers.
 */
export type MediaPanelCommand = 'left' | 'right' | 'up' | 'down' | 'selectAll' | 'open' | 'clear'

type Handler = (command: MediaPanelCommand) => boolean

let handler: Handler | null = null

/** `MediaBrowser` installs its handler on mount; the cleanup clears it. */
export function setMediaPanelCommandHandler(next: Handler | null): void {
  handler = next
}

/** Returns true when a mounted browser handled the command. */
export function dispatchMediaPanelCommand(command: MediaPanelCommand): boolean {
  return handler ? handler(command) : false
}
