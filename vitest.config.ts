import { defineConfig } from 'vitest/config'
import path from 'path'

// Mirror the tsconfig path mappings so tests import the same specifiers as the app.
export default defineConfig({
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
      '@': path.resolve(__dirname, 'src')
    }
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    reporters: ['default']
  }
})
