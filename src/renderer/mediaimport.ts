/**
 * Import — the one path every "bring files into the project" entry point shares:
 * the media panel's Import button, a drop from Explorer, and the File menu / Ctrl+I.
 *
 * Each file goes out as its own `import_media` call, so a multi-file import is one
 * undo step per file — the same granularity the agent gets.
 */
import { useStore } from './store'
import { t } from './i18n'

/** `MediaTab`'s import filter — the media types the original's import panel offers. */
export const EXT_FILTERS = [
  'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi',
  'mp3', 'wav', 'aac', 'm4a', 'aiff', 'aif', 'flac', 'ogg',
  'png', 'jpg', 'jpeg', 'tiff', 'tif', 'webp', 'gif', 'bmp',
  'srt', 'vtt'
]

/**
 * One `import_media` per path; returns how many landed.
 *
 * `folder` is the destination as a *path* (`import_media`'s own key, which creates the
 * folder if it is missing). The media panel passes the folder it is standing in — the
 * original's import lands where you are browsing; everywhere else this is called it is
 * null, i.e. Library.
 */
export async function importMediaPaths(paths: string[], folder?: string | null): Promise<number> {
  if (!paths.length) return 0
  const run = useStore.getState().run
  const dest = folder ? { folder } : {}
  let imported = 0
  for (const path of paths) {
    const res = await run('import_media', { source: { path }, ...dest })
    if (res) imported++
  }
  if (imported) useStore.getState().notify(`Imported ${imported} file${imported === 1 ? '' : 's'}`)
  return imported
}

/** `EditorActions.importMedia` — File ▸ Import Media… / Ctrl+I. */
export async function importMediaDialog(): Promise<void> {
  const paths = await window.palmier.openFiles({
    title: t('Import media'),
    filters: [{ name: 'Media', extensions: EXT_FILTERS }],
    properties: ['openFile', 'multiSelections']
  })
  if (!paths?.length) return
  await importMediaPaths(paths)
}
