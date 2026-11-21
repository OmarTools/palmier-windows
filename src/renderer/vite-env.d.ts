/**
 * Vite's `import.meta.env` typing — `vite/client` isn't referenced by tsconfig, so the
 * two members this renderer actually reads are declared here.
 */
interface ImportMetaEnv {
  /** `true` while `electron-vite dev` serves the renderer; `false` in a built bundle. */
  readonly DEV: boolean
  readonly MODE: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
  /**
   * Vite's compile-time glob import — `i18n` uses it to turn `catalogs/*.json`
   * into one lazy chunk per language (only the boot language's ever loads).
   */
  glob<T = unknown>(pattern: string): Record<string, () => Promise<T>>
}

/** Vite asset imports (the provider logo PNGs in `assets/`). */
declare module '*.png' {
  const src: string
  export default src
}
