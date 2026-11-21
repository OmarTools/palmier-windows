/**
 * UI language — the port of the original's `AppLanguage` enum and the locale
 * resolution half of `AppLocalization`
 * (`Sources/PalmierPro/Localization/{AppLanguage,AppLocalization}.swift`).
 *
 * The original ships one `.lproj` per language under `Resources/Localization`
 * — 28 localizations, keys are the English source strings (genstrings style).
 * This module holds that list plus the "which language does this selection
 * mean?" rules; the translation catalogs themselves are generated from those
 * `.strings` files by `scripts/build-catalogs.mjs` (`npm run i18n:build`) and
 * lazy-loaded by the renderer (`src/renderer/i18n`).
 *
 * Deliberately dependency-free (no `electron`, no DOM) so main, preload and
 * renderer can all import it, and so the resolution ladder stays unit-testable.
 */

/** `Bundle.localizations` minus Base — the 28 shipped `.lproj` identifiers. */
export const LANGUAGES = [
  'ar',
  'bn',
  'cs',
  'da',
  'de',
  'en',
  'es',
  'fi',
  'fr',
  'he',
  'hi',
  'id',
  'it',
  'ja',
  'ko',
  'nb',
  'nl',
  'pl',
  'pt-BR',
  'pt-PT',
  'ru',
  'sv',
  'th',
  'tr',
  'uk',
  'vi',
  'zh-Hans',
  'zh-Hant'
] as const

export type LanguageId = (typeof LANGUAGES)[number]

/** `AppLanguage.system` — follow the OS (the original's `UserDefaults` value "system"). */
export const SYSTEM_LANGUAGE = 'system'

/** What the `appLanguage` setting may hold: an explicit id, or "system". */
export type LanguageSelection = LanguageId | typeof SYSTEM_LANGUAGE

export function isLanguageId(v: unknown): v is LanguageId {
  return typeof v === 'string' && (LANGUAGES as readonly string[]).includes(v)
}

export function isLanguageSelection(v: unknown): v is LanguageSelection {
  return v === SYSTEM_LANGUAGE || isLanguageId(v)
}

/**
 * The original's `Bundle.preferredLocalizations(from:forPreferences:)` reduced
 * to a ladder both processes can run: an explicit valid selection always wins;
 * otherwise the system locale matches by exact tag, then by progressively
 * shorter prefixes ("de-AT" → "de-AT" → "de"), then by the few bare tags whose
 * shipped identifiers don't share them (zh splits by script, pt by region, no
 * ships as nb), and finally English.
 */
export function resolveLanguage(
  selection: string | null | undefined,
  systemLocale: string | null | undefined
): LanguageId {
  // `AppLocalization.init`: a stored identifier that names a shipped
  // localization is used as-is; anything else falls through to the system.
  if (isLanguageId(selection)) return selection

  const tag = (systemLocale ?? '').replace(/_/g, '-').trim()
  if (!tag) return 'en'

  const parts = tag.split('-').filter(Boolean)
  // Prefix ladder: every leading run of subtags, longest first.
  for (let n = parts.length; n > 0; n--) {
    const cand = parts.slice(0, n).join('-').toLowerCase()
    const hit = LANGUAGES.find((l) => l.toLowerCase() === cand)
    if (hit) return hit
  }

  const base = parts[0].toLowerCase()
  // Chinese ships as two written-script identifiers, so the bare "zh" has to
  // split on the region/script subtag before the ladder could collapse it.
  if (base === 'zh') {
    const second = (parts[1] ?? '').toLowerCase()
    return second === 'hant' || second === 'tw' || second === 'hk' || second === 'mo'
      ? 'zh-Hant'
      : 'zh-Hans'
  }
  // Portuguese ships pt-BR / pt-PT only; a bare "pt" takes the first variant.
  if (base === 'pt') return 'pt-BR'
  // Codes the OS may still report under an older or sibling spelling.
  if (base === 'no' || base === 'nn') return 'nb'
  if (base === 'iw') return 'he'
  if (base === 'in') return 'id'

  return 'en'
}
