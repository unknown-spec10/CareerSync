import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { vendorChunkFor } from './vendorChunks.mjs'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiUrl =
    env.VITE_API_BASE_URL || env.VITE_API_URL || 'http://localhost:8000'

  return {
    plugins: [react()],
    build: {
      rollupOptions: {
        // lucide-react icons call createLucideIcon() at module top level;
        // marking it pure lets experimentalMinChunkSize merge tiny shared icon
        // chunks without treating them as side-effectful.
        treeshake: {
          manualPureFunctions: ['createLucideIcon'],
        },
        // Vendor chunks outlive the application code, so a deploy that only
        // touches app code does not invalidate React, the router or axios for
        // returning users. The rules and the reason for each exclusion are in
        // vendorChunks.mjs.
        output: {
          manualChunks: vendorChunkFor,
          // Merge tiny side-effect-free shared chunks (such as per-icon Lucide
          // modules and small helpers) so lazy routes avoid micro-chunk
          // request waterfalls without pulling lazy-only icons into the shell.
          experimentalMinChunkSize: 5000,
        },
      },
    },
    server: {
      port: 3000,
      proxy: {
        '/api': {
          target: apiUrl,
          changeOrigin: true,
        },
        '/upload': {
          target: apiUrl,
          changeOrigin: true,
        },
        '/parse': {
          target: apiUrl,
          changeOrigin: true,
        },
      },
    },
    define: {
      'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl),
      'import.meta.env.VITE_API_BASE_URL': JSON.stringify(apiUrl),
    },
  }
})
