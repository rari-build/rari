import path from 'node:path'
import stylex from '@stylexjs/unplugin'
import tailwindcss from '@tailwindcss/vite'
import { rari } from 'rari/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    stylex.vite(),
    rari({
      images: {
        localPatterns: [{ pathname: '/images/**' }],
      },
      cacheControl: {
        routes: {
          '/bench/small': 'no-store',
          '/bench/table': 'no-store',
          '/headers-test': 'no-store',
          '/metadata-per-request': 'no-store',
          '/use-cache-revalidate': 'no-store',
        },
      },
      cache: {
        handlers: { sqlite: '../../../examples/custom-cache-handler/src/cache-handler.ts' },
      },
      experimental: {
        useCache: true,
        useCacheRemote: {
          handler: 'test',
        },
      },
    }),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
})
