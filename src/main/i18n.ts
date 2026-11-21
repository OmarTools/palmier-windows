/**
 * The running window's UI language — the port of the two lookup moments in
 * `AppLocalization` (`Sources/PalmierPro/Localization/AppLocalization.swift`):
 *
 *  - `activeUiLanguage()` is `init`'s resolution of `selection ?? systemIdentifier`,
 *    re-run on every ask instead of cached at launch: the original restarts the
 *    whole app after a language change, the port reloads the window, and a fresh
 *    preload fetch re-runs this — same visible semantics ("the boot language is
 *    what renders until you restart").
 *  - the per-window *boot* language is remembered for `settings:view` so
 *    `selectedLanguage !== activeLanguage` keeps meaning `requiresRestart` even
 *    after the user has picked a new language but not restarted yet.
 */
import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import { getSettings } from './settings'
import { resolveLanguage } from '@shared/languages'
import type { LanguageId } from '@shared/languages'

/** What a window loading right now would render (`activeIdentifier`). */
export function activeUiLanguage(): LanguageId {
  // Outside a running Electron (vitest, tooling) there is no `app` to ask — the same
  // degradation `mt()` already has for a missing catalog: the English key itself.
  try {
    return resolveLanguage(getSettings().editor.language, app.getLocale())
  } catch {
    return 'en'
  }
}

// ---- main-process strings (`MainMenuBuilder`'s `L10n.string(...)` → the menu bar)

let menuCatalog: Record<string, string> | null = null
let menuCatalogLang: LanguageId | null = null

/**
 * The menu bar's `L10n.string(key:)` — same catalog the renderer loads, read from the
 * checkout next to the app (dev and `out/` runs both live inside it). Outside such a
 * checkout (a packaged build without `src/`), it degrades to the English key exactly
 * like the renderer's `t()` does when a catalog is missing.
 */
export function mt(key: string): string {
  const lang = activeUiLanguage()
  if (lang === 'en') return key
  if (menuCatalogLang !== lang) {
    menuCatalogLang = lang
    menuCatalog = null
    try {
      const file = path.join(app.getAppPath(), 'src', 'renderer', 'i18n', 'catalogs', `${lang}.json`)
      menuCatalog = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>
    } catch {
      menuCatalog = null
    }
  }
  return menuCatalog?.[key] ?? key
}

/** `AppLocalization.activeIdentifier`, frozen per webContents from its sync fetch. */
const bootLanguage = new WeakMap<object, LanguageId>()

export function rememberBootLanguage(sender: object, language: LanguageId): void {
  bootLanguage.set(sender, language)
}

/**
 * The pair `settingsView` needs for one window: its frozen boot language, plus
 * the raw system locale so the view can resolve the *current* selection against
 * it (a window that never asked falls back to a fresh resolution).
 */
export function settingsLanguages(sender: object): { activeLanguage: LanguageId; systemLocale: string } {
  const systemLocale = app.getLocale()
  return {
    activeLanguage: bootLanguage.get(sender) ?? activeUiLanguage(),
    systemLocale
  }
}
