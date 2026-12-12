import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

// Test-only configuration. The application build keeps using vite.config.mjs;
// this file exists solely so unit tests get a DOM environment and the "@"
// alias for reaching src/ modules from any test location.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.js'],
    css: false,
    include: ['src/**/*.test.jsx', 'src/**/*.test.js'],
    // The gate also runs on a 4-core/8 GB dev host, often next to pytest. Two
    // workers and 30s limits keep a loaded run red only when a test really fails;
    // the defaults (3 workers, 5s) turn contention into worker and timeout errors.
    maxWorkers: 2,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
})
