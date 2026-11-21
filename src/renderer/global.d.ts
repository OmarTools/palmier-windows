import type { PalmierApi } from '@shared/api'

declare global {
  interface Window {
    palmier: PalmierApi
  }
}

export {}
