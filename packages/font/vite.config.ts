import { defineConfig } from 'vite-plus'
import { monorepoFmt, monorepoLint } from '../../.config/lint/monorepo'

export default defineConfig({
  fmt: {
    ...monorepoFmt,
    ignorePatterns: [...(monorepoFmt.ignorePatterns ?? []), 'src/google-families.json'],
  },
  lint: {
    ...monorepoLint,
    ignorePatterns: [...(monorepoLint.ignorePatterns ?? []), 'src/google-families.json'],
  },
  pack: {
    entry: {
      index: 'src/index.ts',
      local: 'src/local.ts',
      google: 'src/google.ts',
      vite: 'src/vite/index.ts',
    },
    minify: true,
    deps: {
      neverBundle: ['@capsizecss/metrics', '@capsizecss/unpack', 'vite', 'vite-plus', 'rari'],
    },
  },
})
