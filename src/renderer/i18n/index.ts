/**
 * Renderer i18n — the port of `L10n` / `AppLocalization`
 * (`Sources/PalmierPro/Localization/AppLocalization.swift`).
 *
 * Conventions carried over from the original:
 *  - **Keys are the English source strings** (its genstrings style —
 *    `L10n.string("Language")` keys on the English text), so `t()` falls back to
 *    the key itself and untranslated or port-authored copy renders exactly as it
 *    did before, byte for byte.
 *  - **The catalogs are the original's own translations**, generated from its
 *    `.lproj/Localizable.strings` files by `scripts/build-catalogs.mjs`
 *    (`npm run i18n:build`) — the en catalog is not shipped at all, because the
 *    keys already are English.
 *  - **The language is fixed per window load**: `window.palmier.uiLang` is a sync
 *    IPC the preload ran before this bundle evaluated, and a change takes effect
 *    on the Settings ▸ General restart (the original's relaunch; here the window
 *    reloads). So `t()` needs no reactivity — no context provider, no re-render
 *    on switch — matching how the original builds its views per launch too.
 *
 * Lookups are exact-key. The original's format strings (`%@`, `%lld`) can never
 * match this build's JS-interpolated phrasing, so only the literal (non-format)
 * strings the two codebases share are translated — see README ▸ parity.
 */
import type { LanguageId } from '@shared/languages'

/** The language this window booted with (preload-fetched; `'en'` outside the app). */
export const uiLang: LanguageId | string =
  (typeof window !== 'undefined' && window.palmier?.uiLang) || 'en'

let catalog: Record<string, string> | null = null

/** `L10n.string(key:)` — the lookup, falling back to the English key itself. */
export function t(key: string): string {
  if (!catalog) return key
  return catalog[key] ?? key
}

/**
 * The original's format strings (`L10n.string("Added to %@")`) — substitutes the
 * arguments into the *translated* template (`%@` in order, `%lld` too), so these
 * keys translate exactly like they do in the Swift app.
 */
export function tf(key: string, ...args: Array<string | number>): string {
  let i = 0
  return t(key).replace(/%@|%lld/g, () => String(args[i++] ?? ''))
}

/**
 * `AppLocalization.displayName(for:)` — each language shows its own native name
 * (`Locale(identifier: id).localizedString(forIdentifier: id)` in the original);
 * the system entry renders `L10n.key("System Language")`, localized like every
 * other key. Call at render time: `t()` only resolves after `loadCatalog()`.
 */
export function languageName(id: LanguageId | 'system'): string {
  if (id === 'system') return t('System Language')
  try {
    return new Intl.DisplayNames([id], { type: 'language' }).of(id) ?? id
  } catch {
    return id
  }
}

/**
 * Load the boot language's catalog before the first render (`main.tsx` awaits
 * this). English needs none, and a failed load degrades to English keys — the
 * fallback `t()` already implements.
 */
export async function loadCatalog(): Promise<void> {
  if (uiLang === 'en') return
  const mods = import.meta.glob<{ default: Record<string, string> }>('./catalogs/*.json')
  const load = mods[`./catalogs/${uiLang}.json`]
  if (!load) return
  try {
    const mod = await load()
    catalog = mod.default ?? (mod as unknown as Record<string, string>)
  } catch (e) {
    console.warn('[i18n] catalog load failed:', uiLang, e)
  }
}
