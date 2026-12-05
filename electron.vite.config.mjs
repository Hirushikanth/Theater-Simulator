import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

const __dirname = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rolldownOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.js')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rolldownOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.js')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    build: {
      // electron-vite 6 disables renderer minification by default; keep the
      // shipped bundle minified as it was before the upgrade.
      minify: true,
      // three.js is one vendor chunk; it's expected to exceed Vite's 500 kB hint.
      chunkSizeWarningLimit: 600,
      rolldownOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html')
        },
        output: {
          // Split the single chunk so app edits stop invalidating the
          // three/vendor hashes. Scoped to renderer — main/preload untouched.
          codeSplitting: {
            groups: [
              { name: 'three', test: /node_modules[\\/]three[\\/]/ },
              { name: 'vendor', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }
            ]
          }
        }
      }
    },
    plugins: [react()]
  }
})
