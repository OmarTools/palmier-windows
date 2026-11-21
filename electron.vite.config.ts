import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': path.resolve(__dirname, 'src/shared') }
    },
    build: {
      rollupOptions: { input: path.resolve(__dirname, 'src/main/index.ts') }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    // The preload imports `@shared/languages` as a *value* (the language-id guard),
    // so it needs the same alias main and renderer already have — its older
    // `@shared/*` imports were type-only and never reached the bundler.
    resolve: {
      alias: { '@shared': path.resolve(__dirname, 'src/shared') }
    },
    build: { rollupOptions: { input: path.resolve(__dirname, 'src/preload/index.ts') } }
  },
  renderer: {
    plugins: [react()],
    resolve: {
      alias: { '@shared': path.resolve(__dirname, 'src/shared'), '@': path.resolve(__dirname, 'src/renderer') }
    },
    build: { rollupOptions: { input: path.resolve(__dirname, 'src/renderer/index.html') } }
  }
})
