# Custom cache handler

Keeps rari's page, layout and `fetch` caches in a SQLite file, so they survive restarts and are shared by every server process on the machine. `src/cache-handler.ts` is the handler and `vite.config.ts` registers it.

```bash
pnpm build
pnpm start
```

Custom handlers are used in production only; `rari dev` keeps these caches in memory. Set `CACHE_DATABASE` to change where the file is stored.
