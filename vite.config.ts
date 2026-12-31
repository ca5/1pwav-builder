import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import type { Plugin, UserConfig } from 'vite'
import type { InlineConfig } from 'vitest'

interface VitestConfigExport extends UserConfig {
  test?: InlineConfig
}

const STATIC_DOCS = ['README.md', 'LICENSE'] as const

function exposeRepoDocsPlugin(): Plugin {
  return {
    name: 'expose-repo-docs',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split('?')[0]
        const docName = STATIC_DOCS.find((name) => pathname === `/${name}`)
        if (!docName) {
          next()
          return
        }
        const filePath = resolve(__dirname, docName)
        if (!existsSync(filePath)) {
          next()
          return
        }
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end(readFileSync(filePath, 'utf-8'))
      })
    },
    closeBundle() {
      const distDir = resolve(__dirname, 'dist')
      if (!existsSync(distDir)) return
      for (const docName of STATIC_DOCS) {
        const src = resolve(__dirname, docName)
        if (existsSync(src)) {
          copyFileSync(src, resolve(distDir, docName))
        }
      }
      writeFileSync(resolve(distDir, '.nojekyll'), '')
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  base: './',
  plugins: [react(), exposeRepoDocsPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    exclude: ['node_modules/**'],
  },
} as VitestConfigExport)
