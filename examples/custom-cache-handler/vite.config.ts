import { rari } from 'rari/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    rari({
      cache: {
        handlers: { sqlite: './src/cache-handler.ts' },
        layers: {
          response: { handler: 'sqlite', defaultTtlSecs: 300 },
          layout: { handler: 'sqlite', defaultTtlSecs: 300 },
          fetch: { handler: 'sqlite' },
        },
      },
    }),
  ],
})
