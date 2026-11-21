/**
 * Shared shapes for the Settings ▸ Skills pane IPC — the data views of
 * `SkillStore` / `SkillCatalog` (main computes the community-state resolution
 * exactly like `SkillCommunityState.resolve` in the original's `SkillRows.swift`,
 * so the renderer only sorts and renders).
 */

/** `SkillCommunityState` — resolved against the ledger and the catalog. */
export type SkillStatus = 'local' | 'upToDate' | 'update' | 'modified' | 'available'

export type SkillOriginView = 'local' | 'community' | 'community_modified'

export interface SkillRowView {
  id: string
  name: string
  description: string
  status: SkillStatus
  origin: SkillOriginView
  /** The skill folder path with the home directory collapsed to `~`. */
  displayPath: string
}

export interface SkillCommunityRowView {
  id: string
  name: string
  description: string
  status: SkillStatus
  /** Whether the id is also present in the local store. */
  installed: boolean
}

export interface SkillsStateView {
  installed: SkillRowView[]
  community: SkillCommunityRowView[]
  /** Catalog refresh in flight (`SkillCatalog.isLoading`). */
  isLoading: boolean
  /** `SkillCatalog.lastError` — null when the last refresh succeeded. */
  lastError: string | null
  /** The new-skill template document (`SkillStore.newSkillTemplate`). */
  template: string
  /** The skills root folder (for display + Open Skills Folder). */
  folder: string
}

export type SkillExternalAgentId = 'claude' | 'codex' | 'cursor'

export interface SkillActionResult {
  ok: boolean
  error?: string
}

export interface SkillCreateResult extends SkillActionResult {
  id?: string
}

export interface SkillCopyResult extends SkillActionResult {
  path?: string
}
