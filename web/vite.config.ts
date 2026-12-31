import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { rari } from 'rari/vite'
import { defineConfig } from 'vite-plus'
import { monorepoFmt, monorepoLint } from '../.config/lint/monorepo'
import { siteUrl } from './src/lib/site'

export default defineConfig({
  fmt: monorepoFmt,
  lint: monorepoLint,
  plugins: [
    rari({
      compiler: true,
      origin: siteUrl,
      csp: {
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://t.rari.build',
          'https://js.sentry-cdn.com',
        ],
        connectSrc: [
          "'self'",
          'ws:',
          'wss:',
          'https://t.rari.build',
          'https://*.ingest.us.sentry.io',
        ],
        workerSrc: ["'self'", 'blob:', 'https://t.rari.build'],
      },
      cacheControl: {
        routes: {
          '/*': 'public, max-age=7200, stale-while-revalidate=86400',
        },
      },
      cache: {
        maxBytes: 24 * 1024 * 1024,
        layers: {
          response: { maxEntries: 40 },
          layout: { maxEntries: 40 },
          image: { maxEntries: 20 },
          og: { maxEntries: 20 },
          fetch: { maxEntries: 32 },
        },
      },
    }),
    tailwindcss(),
  ],
  environments: {
    client: {
      build: {
        rolldownOptions: {
          preserveEntrySignatures: false,
          output: {
            codeSplitting: {
              inlineChunks: {
                maxSize: 10 * 1024,
                exclude: /\/src\/components\/mdx\//,
              },
            },
          },
        },
      },
    },
  },
  build: {
    chunkSizeWarningLimit: 2000,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'react',
              test: /node_modules\/(?:react|react-dom|scheduler)\//,
              priority: 1,
            },
            { name: 'posthog', test: /node_modules\/(?:@posthog|posthog-js)\// },
            { name: 'sentry', test: /node_modules\/@sentry/ },
            { name: 'pele', test: /node_modules\/pele\// },
          ],
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
})
