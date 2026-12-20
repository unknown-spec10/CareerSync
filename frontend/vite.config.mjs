import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { vendorChunkFor } from './vendorChunks.mjs'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiUrl = env.VITE_API_BASE_URL || env.VITE_API_URL || 'http://localhost:8000'

  return {
    plugins: [react()],
    build: {
      rollupOptions: {
        // Vendor and shared UI chunks outlive the application code, so a deploy
        // that only touches route code does not invalidate React, the router,
        // axios, icons, or shared primitives for returning users. The rules and
        // the reason for each exclusion are in vendorChunks.mjs.
        output: {
          manualChunks: vendorChunkFor,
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
        }
      }
    },
    define: {
      'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl),
      'import.meta.env.VITE_API_BASE_URL': JSON.stringify(apiUrl)
    }
  }
})
