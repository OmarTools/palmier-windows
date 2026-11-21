/**
 * Skills backend — the port of `Agent/Skills/SkillStore.swift`,
 * `SkillStore`'s frontmatter helpers in `Skill.swift`, and `SkillCatalog.swift`.
 *
 * A skill is a folder under `~/.palmier/skills/<id>/` with a `SKILL.md` file whose
 * YAML-ish frontmatter carries `name` and `description`; the body is the procedure
 * the in-app agent loads with `read_skill`. The community catalog is the
 * `palmier-io/palmier-skills` repo (raw GitHub CDN, overridable with
 * `PALMIER_SKILLS_BASE` for a local clone); catalog installs are bookkept in a
 * `.installed.json` ledger beside the skill folders, and the launch sync
 * auto-installs catalog skills the user has never had and never suppressed.
 *
 * The Swift original runs every scan off the main actor and serializes mutations
 * through a task queue. JS is single-threaded, so the file work here is plain
 * synchronous fs — the only await points are the two network fetches (catalog
 * body + catalog.json), and `install` re-validates inside the write exactly like
 * the original re-checks inside its serialized block.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash } from 'crypto'
import { fileURLToPath } from 'url'
import { shell } from 'electron'
import { storageDir } from './store'

// ---------------------------------------------------------------------------
// Model types (Skill.swift / SkillStore.swift)
// ---------------------------------------------------------------------------

export const SKILL_LIMITS = {
  maximumNameLength: 120,
  maximumDescriptionLength: 500,
  maximumInstructionsLength: 50_000
} as const

export interface Skill {
  /** Folder name under the skills root. */
  id: string
  name: string
  description: string
  /** Absolute path of the SKILL.md file. */
  path: string
}

export type SkillOrigin = 'community' | 'community_modified' | 'local'

export interface SkillCatalogEntry {
  id: string
  name: string
  description: string
  /** Content hash of the SKILL.md — the version anchor. */
  sha: string
  /** Repo-relative path of the SKILL.md body. */
  path: string
}

export interface SkillLedger {
  installed: Record<string, string>
  suppressed: Set<string>
}

/** External coding agents that read the same SKILL.md format from their own folders. */
export type SkillExternalAgentId = 'claude' | 'codex' | 'cursor'

export const SKILL_EXTERNAL_AGENTS: ReadonlyArray<{
  id: SkillExternalAgentId
  label: string
  skillsDirectory: string
}> = [
  { id: 'claude', label: 'Claude', skillsDirectory: path.join(os.homedir(), '.claude', 'skills') },
  { id: 'codex', label: 'Codex', skillsDirectory: path.join(os.homedir(), '.codex', 'skills') },
  { id: 'cursor', label: 'Cursor', skillsDirectory: path.join(os.homedir(), '.cursor', 'skills') }
]

export const NEW_SKILL_TEMPLATE = [
  '---',
  'name: New skill',
  'description: Describe in one line when the assistant should use this skill.',
  '---',
  '',
  '## Workflow',
  '1. First step.',
  '2. Second step.'
].join('\n')

// ---------------------------------------------------------------------------
// SkillFrontmatter (Skill.swift) — line-based, deliberately simple, exact port.
// ---------------------------------------------------------------------------

const trimWS = (s: string): string => s.replace(/^[ \t\r]+|[ \t\r]+$/g, '')

export const SkillFrontmatter = {
  /** Splits a SKILL.md into its frontmatter fields and body. */
  parse(text: string): { fields: Record<string, string>; body: string } {
    const fields: Record<string, string> = {}
    const lines = text.split('\n')
    if (trimWS(lines[0] ?? '') !== '---') return { fields, body: text }
    let i = 1
    while (i < lines.length && trimWS(lines[i]) !== '---') {
      const line = lines[i]
      const colon = line.indexOf(':')
      if (colon >= 0) {
        const key = trimWS(line.slice(0, colon))
        let value = trimWS(line.slice(colon + 1))
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
          value = value.slice(1, -1)
        }
        if (key) fields[key] = value
      }
      i += 1
    }
    const body = i + 1 < lines.length ? lines.slice(i + 1).join('\n').trim() : ''
    return { fields, body }
  },

  /** The two nonempty frontmatter fields a valid skill requires. */
  requiredFields(text: string): { name: string; description: string; body: string } | null {
    const parsed = SkillFrontmatter.parse(text)
    const name = parsed.fields['name']
    const description = parsed.fields['description']
    if (!name || !trimWS(name) || !description || !trimWS(description)) return null
    return { name, description, body: parsed.body }
  },

  /** Rebuilds the whole document from fields (the no-frontmatter fallback path). */
  contents(name: string, description: string, instructions: string): string {
    return `---\nname: ${name}\ndescription: ${description}\n---\n\n${instructions}`
  },

  /** Updates only the named frontmatter fields / body, leaving the rest intact. */
  replacingFields(
    text: string,
    patch: { name?: string; description?: string; instructions?: string }
  ): string {
    const lines = text.split('\n')
    const firstIsFence = trimWS(lines[0] ?? '') === '---'
    const closingIndex = firstIsFence ? lines.findIndex((l, idx) => idx > 0 && trimWS(l) === '---') : -1
    if (!firstIsFence || closingIndex < 0) {
      const parsed = SkillFrontmatter.parse(text)
      return SkillFrontmatter.contents(
        patch.name ?? parsed.fields['name'] ?? 'New skill',
        patch.description ?? parsed.fields['description'] ?? 'Describe when to use this skill.',
        patch.instructions ?? parsed.body
      )
    }

    let close = closingIndex
    const replace = (key: string, value: string): void => {
      const index = lines.findIndex((line, idx) => {
        if (idx < 1 || idx >= close) return false
        const colon = line.indexOf(':')
        return colon >= 0 && trimWS(line.slice(0, colon)) === key
      })
      if (index >= 0) lines[index] = `${key}: ${value}`
      else {
        lines.splice(close, 0, `${key}: ${value}`)
        close += 1
      }
    }

    if (patch.name !== undefined) replace('name', patch.name)
    if (patch.description !== undefined) replace('description', patch.description)
    if (patch.instructions === undefined) return lines.join('\n')
    return lines.slice(0, close + 1).join('\n') + '\n\n' + patch.instructions
  }
}

/** `sha12(_:)` — first 12 hex chars of the SHA-256 of the raw bytes. */
export function sha12(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 12)
}

/** `SkillStore.suggestedID(for:)` — slug of the name. */
export function suggestedSkillID(name: string): string {
  const words = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  const candidate = words
    .join('-')
    .slice(0, 64)
    .replace(/^-+|-+$/g, '')
  return candidate === '' ? 'new-skill' : candidate
}

/** `SkillStore.skillOrigin(installedSHA:localSHA:)`. */
export function skillOrigin(installedSHA: string | undefined, localSHA: string | undefined): SkillOrigin {
  if (installedSHA === undefined) return 'local'
  return localSHA === installedSHA ? 'community' : 'community_modified'
}

/** `SkillStore.shouldAutomaticallyInstall(...)` — the launch-sync policy, pure. */
export function shouldAutomaticallyInstall(
  localSHA: string | undefined,
  installedSHA: string | undefined,
  catalogSHA: string,
  isSuppressed: boolean
): boolean {
  if (isSuppressed) return false
  if (localSHA === undefined) return installedSHA === undefined
  if (installedSHA === undefined) return false
  return localSHA === installedSHA && installedSHA !== catalogSHA
}

/** `isValidSkillId` — one safe path component. */
export function isValidSkillId(id: string): boolean {
  return id !== '' && id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\\')
}

/** `SkillStore.skillDirectory(for:)` — resolved only for a safe id under the root. */
export function skillDirectoryFor(id: string, directory: string): string | null {
  if (!isValidSkillId(id)) return null
  const dir = path.resolve(directory, id)
  const root = path.resolve(directory)
  if (dir !== root && !dir.startsWith(root + path.sep)) return null
  return dir
}

// ---------------------------------------------------------------------------
// SkillStore — `~/.palmier/skills/` is the single source of truth.
// ---------------------------------------------------------------------------

interface SkillScan {
  skills: Skill[]
  bodies: Record<string, string>
  shas: Record<string, string>
}

interface ParsedSkill {
  skill: Skill
  body: string
  sha: string
}

const LEDGER_VERSION = 1

export class SkillStore {
  readonly directory: string
  private skillsMap: Skill[] = []
  private bodyCache: Record<string, string> = {}
  private shaCache: Record<string, string> = {}
  private ledger: SkillLedger = { installed: {}, suppressed: new Set<string>() }

  constructor(directory: string = path.join(os.homedir(), '.palmier', 'skills')) {
    this.directory = directory
    this.reload()
  }

  // -- scanned state ---------------------------------------------------------

  get skills(): Skill[] {
    return this.skillsMap
  }

  /** Catalog-installed skills: id → the sha installed. */
  get installed(): Record<string, string> {
    return this.ledger.installed
  }

  body(id: string): string | undefined {
    return this.bodyCache[id]
  }

  contentSHA(id: string): string | undefined {
    return this.shaCache[id]
  }

  localSha(skill: Skill): string | undefined {
    return this.shaCache[skill.id]
  }

  origin(id: string): SkillOrigin {
    return skillOrigin(this.ledger.installed[id], this.shaCache[id])
  }

  /** One-line list of skills; full content loads on demand (`skillIndex`). */
  get skillIndex(): string {
    return this.skillsMap.map((s) => `- ${s.id}: ${s.description}`).join('\n')
  }

  rawContents(skill: Skill): string | null {
    try {
      return fs.readFileSync(skill.path, 'utf8')
    } catch {
      return null
    }
  }

  byId(id: string): Skill | undefined {
    return this.skillsMap.find((s) => s.id === id)
  }

  /** `SkillStore.scan` — read every `<id>/SKILL.md` that parses. */
  scan(): SkillScan {
    const found: Skill[] = []
    const bodies: Record<string, string> = {}
    const shas: Record<string, string> = {}
    let entries: string[] = []
    try {
      entries = fs.readdirSync(this.directory)
    } catch {
      return { skills: found, bodies, shas }
    }
    for (const id of entries) {
      const md = path.join(this.directory, id, 'SKILL.md')
      let text: string
      try {
        text = fs.readFileSync(md, 'utf8')
      } catch {
        continue
      }
      const parsed = SkillFrontmatter.requiredFields(text)
      if (!parsed) continue
      found.push({ id, name: parsed.name, description: parsed.description, path: md })
      bodies[id] = parsed.body
      shas[id] = sha12(Buffer.from(text, 'utf8'))
    }
    found.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return { skills: found, bodies, shas }
  }

  /** Re-scan the folder and re-read the ledger (`reloadSkills`). */
  reload(): void {
    const scan = this.scan()
    this.skillsMap = scan.skills
    this.bodyCache = scan.bodies
    this.shaCache = scan.shas
    this.ledger = this.loadLedger()
  }

  // -- ledger ----------------------------------------------------------------

  private get ledgerPath(): string {
    return path.join(this.directory, '.installed.json')
  }

  private loadLedger(): SkillLedger {
    let raw: string
    try {
      raw = fs.readFileSync(this.ledgerPath, 'utf8')
    } catch {
      return { installed: {}, suppressed: new Set<string>() }
    }
    return SkillStore.decodeLedger(raw)
  }

  /** `decodeLedger` — the v1 shape, or the legacy flat `{id: sha}` map. */
  static decodeLedger(raw: string): SkillLedger {
    let data: unknown
    try {
      data = JSON.parse(raw)
    } catch {
      return { installed: {}, suppressed: new Set<string>() }
    }
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const obj = data as Record<string, unknown>
      if (obj['version'] === LEDGER_VERSION && obj['installed'] && typeof obj['installed'] === 'object') {
        const installed: Record<string, string> = {}
        for (const [k, v] of Object.entries(obj['installed'] as Record<string, unknown>)) {
          if (typeof v === 'string') installed[k] = v
        }
        const suppressed = new Set<string>()
        if (Array.isArray(obj['suppressed'])) {
          for (const v of obj['suppressed']) if (typeof v === 'string') suppressed.add(v)
        }
        return { installed, suppressed }
      }
      // Legacy: the file is the flat installed map itself.
      const installed: Record<string, string> = {}
      let looksLikeMap = true
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') installed[k] = v
        else {
          looksLikeMap = false
          break
        }
      }
      if (looksLikeMap) return { installed, suppressed: new Set<string>() }
    }
    return { installed: {}, suppressed: new Set<string>() }
  }

  private persistLedger(): void {
    const payload = {
      version: LEDGER_VERSION,
      installed: this.ledger.installed,
      suppressed: [...this.ledger.suppressed].sort()
    }
    fs.mkdirSync(this.directory, { recursive: true })
    fs.writeFileSync(this.ledgerPath, JSON.stringify(payload, null, 2), 'utf8')
  }

  // -- create / update / delete ---------------------------------------------

  /** `createSkill(raw:preferredID:)` — returns the new id or null. */
  createSkill(raw: string, preferredID?: string): string | null {
    if (!SkillFrontmatter.requiredFields(raw)) return null
    const id = SkillStore.createSkillFile(raw, preferredID, this.directory)
    if (id === null) return null
    this.reload()
    return id
  }

  /** `createSkillFile` — throws on a preferred-id collision with different content. */
  private static createSkillFile(raw: string, preferredID: string | undefined, directory: string): string | null {
    const validatedPreferredID = preferredID && isValidSkillId(preferredID) ? preferredID : undefined
    const baseID = validatedPreferredID ?? 'new-skill'
    let id = baseID
    if (validatedPreferredID !== undefined) {
      const existing = path.join(directory, id, 'SKILL.md')
      let existingText: string | null = null
      try {
        existingText = fs.readFileSync(existing, 'utf8')
      } catch {
        existingText = null
      }
      if (existingText !== null) {
        if (existingText !== raw) {
          throw new Error(`fileWriteFileExists: ${existing}`)
        }
        return id
      }
    } else {
      let n = 2
      while (fs.existsSync(path.join(directory, id))) {
        id = `${baseID}-${n}`
        n += 1
      }
    }
    const dir = path.join(directory, id)
    const md = path.join(dir, 'SKILL.md')
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(md, raw, 'utf8')
    } catch (e) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch { /* best-effort rollback, same as the original */ }
      throw e
    }
    return id
  }

  /** `update(_:name:description:instructions:)` — line-level frontmatter patch. */
  update(
    skill: Skill,
    patch: { name?: string; description?: string; instructions?: string }
  ): 'updated' | 'unchanged' | 'failed' {
    let raw: string
    try {
      raw = fs.readFileSync(skill.path, 'utf8')
    } catch {
      return 'failed'
    }
    const updated = SkillFrontmatter.replacingFields(raw, patch)
    if (updated !== raw) {
      try {
        fs.writeFileSync(skill.path, updated, 'utf8')
      } catch {
        return 'failed'
      }
    }
    this.reload()
    const saved = this.byId(skill.id)
    if (!saved) return 'failed'
    return updated !== raw ? 'updated' : 'unchanged'
  }

  /** `save(_:raw:)` — validate the whole document, then write it. */
  save(skill: Skill, raw: string): boolean {
    if (!SkillFrontmatter.requiredFields(raw)) return false
    try {
      fs.writeFileSync(skill.path, raw, 'utf8')
    } catch {
      return false
    }
    this.reload()
    return true
  }

  /** `rename(_:to:)` — updates only the `name` field. */
  rename(skill: Skill, to: string): void {
    const trimmed = to.trim()
    if (!trimmed || trimmed === skill.name) return
    let text: string
    try {
      text = fs.readFileSync(skill.path, 'utf8')
    } catch {
      return
    }
    fs.writeFileSync(skill.path, SkillFrontmatter.replacingFields(text, { name: trimmed }), 'utf8')
    this.reload()
  }

  /** `delete(_:)` — ledger suppress first, folder removal second, rollback on failure. */
  delete(skill: Skill): boolean {
    const originalInstalled = { ...this.ledger.installed }
    const originalSuppressed = new Set(this.ledger.suppressed)
    delete this.ledger.installed[skill.id]
    this.ledger.suppressed.add(skill.id)
    try {
      this.persistLedger()
    } catch {
      return false
    }
    try {
      fs.rmSync(path.dirname(skill.path), { recursive: true, force: true })
    } catch {
      this.ledger.installed = originalInstalled
      this.ledger.suppressed = originalSuppressed
      try {
        this.persistLedger()
      } catch { /* restore failed too — matches the original's best-effort */ }
      return false
    }
    this.reload()
    return true
  }

  // -- catalog install -------------------------------------------------------

  /** `automaticallyInstalls(_:ledger:)` — the launch-sync decision per entry. */
  automaticallyInstalls(entry: SkillCatalogEntry): boolean {
    const skill = this.byId(entry.id)
    return shouldAutomaticallyInstall(
      skill ? this.localSha(skill) : undefined,
      this.ledger.installed[entry.id],
      entry.sha,
      this.ledger.suppressed.has(entry.id)
    )
  }

  /** `install(_:automatically:)` — fetch, hash-check, write, bookkeep. */
  async install(entry: SkillCatalogEntry, automatically = false): Promise<boolean> {
    const dir = skillDirectoryFor(entry.id, this.directory)
    if (!dir) return false
    let data: Buffer
    try {
      data = await SkillCatalog.fetchBody(entry.path)
    } catch {
      return false
    }
    if (sha12(data) !== entry.sha) return false
    const text = data.toString('utf8')
    if (Buffer.compare(Buffer.from(text, 'utf8'), data) !== 0) return false // invalid UTF-8
    const md = path.join(dir, 'SKILL.md')
    if (!SkillFrontmatter.requiredFields(text)) return false
    if (automatically) {
      this.reload()
      if (!this.automaticallyInstalls(entry)) return false
    }
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(md, text, 'utf8')
    } catch {
      return false
    }
    this.reload()
    if (!this.byId(entry.id)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch { /* best-effort rollback */ }
      return false
    }
    this.ledger.installed[entry.id] = entry.sha
    this.ledger.suppressed.delete(entry.id)
    try {
      this.persistLedger()
    } catch {
      return false
    }
    return true
  }

  // -- folder helpers --------------------------------------------------------

  /** `openFolder()` — reveal the skills root in Explorer (creating it first). */
  openFolder(): void {
    try {
      fs.mkdirSync(this.directory, { recursive: true })
    } catch { /* openPath below surfaces the failure */ }
    void shell.openPath(this.directory)
  }

  /** `reveal(_:)` — select the file in Explorer (`Show in Finder` on macOS). */
  reveal(target: string): void {
    shell.showItemInFolder(target)
  }

  /**
   * `copy(_:to:)` — under a `palmier-` prefix so we only overwrite our own prior
   * copy. Returns the destination folder or null.
   */
  copy(skill: Skill, agentID: SkillExternalAgentId): string | null {
    const agent = SKILL_EXTERNAL_AGENTS.find((a) => a.id === agentID)
    if (!agent) return null
    const source = path.dirname(skill.path)
    const dest = path.join(agent.skillsDirectory, `palmier-${skill.id}`)
    try {
      fs.mkdirSync(agent.skillsDirectory, { recursive: true })
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true })
      fs.cpSync(source, dest, { recursive: true })
      return dest
    } catch {
      return null
    }
  }
}

// ---------------------------------------------------------------------------
// SkillCatalog — the community repo. (`SkillCatalog.swift`)
// ---------------------------------------------------------------------------

export class SkillCatalog {
  private entriesList: SkillCacheEntry[] = []
  private loading = false
  private error: string | null = null

  private get cachePath(): string {
    return path.join(storageDir(), 'skill-catalog.json')
  }

  /** Catalog base — `PALMIER_SKILLS_BASE` (a local clone / file:// URL) overrides. */
  static get base(): string {
    return process.env['PALMIER_SKILLS_BASE'] ?? 'https://raw.githubusercontent.com/palmier-io/palmier-skills/main'
  }

  static bodyURL(repoPath: string): string {
    return `${SkillCatalog.base}/${repoPath}`
  }

  constructor() {
    this.entriesList = SkillCatalog.readCache(this.cachePath)
  }

  get entries(): SkillCacheEntry[] {
    return this.entriesList
  }

  get isLoading(): boolean {
    return this.loading
  }

  get lastError(): string | null {
    return this.error
  }

  entry(id: string): SkillCacheEntry | undefined {
    return this.entriesList.find((e) => e.id === id)
  }

  private static readCache(cachePath: string): SkillCacheEntry[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
      return SkillCatalog.validateEntries(parsed)
    } catch {
      return []
    }
  }

  private static validateEntries(data: unknown): SkillCacheEntry[] {
    if (!Array.isArray(data)) return []
    const out: SkillCacheEntry[] = []
    for (const item of data) {
      if (!item || typeof item !== 'object') continue
      const e = item as Record<string, unknown>
      if (
        typeof e['id'] === 'string' && typeof e['name'] === 'string' &&
        typeof e['description'] === 'string' && typeof e['sha'] === 'string' &&
        typeof e['path'] === 'string'
      ) {
        out.push({ id: e['id'], name: e['name'], description: e['description'], sha: e['sha'], path: e['path'] })
      }
    }
    return out
  }

  /** `refresh()` — fetch catalog.json, cache it, replace entries. */
  async refresh(): Promise<boolean> {
    if (this.loading) return false
    this.loading = true
    this.error = null
    try {
      const res = await fetch(`${SkillCatalog.base}/catalog.json`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      const entries = SkillCatalog.validateEntries(JSON.parse(text))
      this.entriesList = entries
      try {
        fs.mkdirSync(path.dirname(this.cachePath), { recursive: true })
        fs.writeFileSync(this.cachePath, text, 'utf8')
      } catch { /* a failed cache write must not fail the refresh */ }
      return true
    } catch (e) {
      this.error = (e as Error)?.message ?? String(e)
      this.entriesList = SkillCatalog.readCache(this.cachePath)
      return false
    } finally {
      this.loading = false
    }
  }

  /** `fetch(_:)` — file URLs read directly, http(s) through fetch, bare paths as-is. */
  static async fetchBody(repoPath: string): Promise<Buffer> {
    const url = SkillCatalog.bodyURL(repoPath)
    if (url.startsWith('http://') || url.startsWith('https://')) {
      const res = await fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    }
    if (url.startsWith('file://')) {
      return fs.readFileSync(fileURLToPath(url))
    }
    // A local-clone base without the file:// scheme — the joined path is the file.
    return fs.readFileSync(url)
  }
}

interface SkillCacheEntry {
  id: string
  name: string
  description: string
  sha: string
  path: string
}

// ---------------------------------------------------------------------------
// Shared singletons + the launch sync (`AppDelegate.startSkillSync`)
// ---------------------------------------------------------------------------

export const skillStore = new SkillStore()
export const skillCatalog = new SkillCatalog()

let syncInFlight: Promise<void> | null = null

/** `performSkillSync` — reload, refresh the catalog, auto-install per the ledger. */
export function performSkillSync(): Promise<void> {
  if (syncInFlight) return syncInFlight
  syncInFlight = (async () => {
    try {
      skillStore.reload()
      if (!(await skillCatalog.refresh())) return
      for (const entry of skillCatalog.entries) {
        if (!skillStore.automaticallyInstalls(entry)) continue
        await skillStore.install(entry, true)
      }
    } finally {
      syncInFlight = null
    }
  })()
  return syncInFlight
}
