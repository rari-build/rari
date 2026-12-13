## [@rari/font@0.18.0] - 2026-12-13

## Highlights

- **Fix: pages that read headers or cookies could be served to other visitors.** rari decided whether a page could go in its shared cache by asking a JS worker whether the last render read request data, and with more than one worker (`jsPoolSize` above 1) it often asked the wrong one. With `RARI_ORIGIN` or `origin` set, the startup cache warmup also stored such pages with no dynamic check. Either way, a page using `headers()` or `cookies()` could be cached and shown to everyone. The decision now comes from the render that served the request, and an unknown answer means "don't cache". If you ran with `jsPoolSize` above 1 or with an origin set, upgrade.
- **`use cache` works across rendering workers:** cached values that are plain data (strings, numbers, booleans, arrays and plain objects) are now stored once for the whole server, so every worker returns the same cached value, and `revalidateTag` clears an entry for all of them. Other values, such as React elements or dates, are still cached per worker and are invalidated everywhere by `revalidateTag`. The tag registry used by the file (redb) and Redis stores is shared too, so `revalidateTag` now reaches entries written by any worker.
- **`node:domain` loads on first import:** importing `domain` no longer fails with `process.on is not a function` the first time it's used.
- **Uses every CPU core by default:** in production, rari now runs one rendering worker per available CPU core (container CPU limits included), up to 8, instead of one. On an 8-core machine that took a 1,000-row table page from about 350 to about 1,280 requests per second. See [Rendering workers](https://rari.build/docs/getting-started/deploying#rendering-workers).
- **Smaller server-rendered HTML:** the RSC payload is no longer embedded twice (once as text and again as base64). Pages that contain binary Flight rows still get the binary copy.
- **Fewer JS calls per request:** in production, routes without `metadata` / `generateMetadata` skip the metadata call, static metadata is reused after the first request, and pages with route parameters skip the not-found check when they don't export `getData`.
- **Cheaper client-side navigation:** an RSC navigation request makes one JS call and no longer round-trips the payload through base64.
- **Binary RSC payloads survive navigation:** typed arrays passed to client components now arrive intact on every client-side navigation. Before, routes without a `loading.tsx` sent a lossy text copy that replaced invalid UTF-8 bytes.
- **Metadata accepts every documented form:** `keywords` as a string, `robots` as a string, `viewport` as an object, single icon objects, and `twitter.images` objects now render. `robots.noarchive` / `nosnippet` / `noimageindex`, `openGraph.locale` and `icons.shortcut` are now emitted. One invalid field no longer drops a page's whole metadata; only that field is skipped, with a warning naming it.
- **`@rari/font`:** font support moved into its own package, so apps without fonts no longer install `@capsizecss/metrics` (about 38 MB, 30,000 files).

## Breaking Changes

- **`rari/font` moved to `@rari/font`:** `rari/font`, `rari/font/local` and `rari/font/google` are removed, and a build that imports them fails with a message explaining the move. To migrate, run `npm i @rari/font` and replace `rari/font/` with `@rari/font/` in imports. Options and return values are unchanged, and no config change is needed: the rari Vite plugin registers fonts when `@rari/font` is installed.
- **New default `Cache-Control` for HTML:** server-rendered HTML is now sent with `public, max-age=0, must-revalidate` instead of `public, max-age=31536000, stale-while-revalidate=86400`, so browsers and CDNs revalidate (a cheap 304 against the ETag) instead of keeping a page for a year. rari's own page cache now keeps a page for `cache.layers.response.defaultTtlSecs` (60 seconds by default) unless the route's `Cache-Control` sets `s-maxage` or a non-zero `max-age`. To keep long client caching for a route, set it in `cacheControl.routes`. See [Caching](https://rari.build/docs/getting-started/deploying#caching).
- **More rendering workers by default, so more memory:** production servers now start one rendering worker per CPU core, up to 8, instead of one. Each worker uses memory (about 85 MB under load in our table benchmark), so an 8-core server uses several hundred MB more. To keep the old behavior, set `jsPoolSize: 1` in the rari Vite plugin options, or `RARI_JS_POOL_SIZE=1`.

### 🚀 Features

- feat!: split @rari/font, cut per-request JS work, accept all metadata
forms

Performance
- Embed the RSC payload in HTML once; only binary Flight rows add a
  base64 copy (RARI-19)
- Skip the metadata JS call for routes without metadata, and reuse
  static metadata after the first request in production (RARI-18)
- Skip the not-found check for pages without getData, and cache built
  module lookups so requests skip filesystem checks (RARI-37)
- Make RSC navigation one JS call; binary payloads reach Rust as raw
  bytes through op_rari_put_rsc_binary, never base64 (RARI-38)

Fixes
- Accept every form the Metadata type allows (keywords and robots as
  strings, viewport objects, single icon objects, twitter.images
  objects) and emit robots noarchive/nosnippet/noimageindex,
  openGraph.locale and icons.shortcut. An invalid field is now skipped
  with a warning instead of dropping the page's metadata (RARI-44)
- Binary RSC payloads (e.g. typed arrays passed to client components)
  survive client-side navigation; routes without loading.tsx used to
  send a lossy text copy

BREAKING CHANGE: rari/font, rari/font/local and rari/font/google moved
to the new @rari/font package. Run `npm i @rari/font` and replace
`rari/font/` with `@rari/font/` in imports; importing the old paths
fails the build with a message. Apps without fonts no longer install
@capsizecss/metrics (RARI-31).

BREAKING CHANGE: server-rendered HTML now defaults to `Cache-Control:
public, max-age=0, must-revalidate` instead of a one-year max-age.
rari's page cache keeps pages for cache.layers.response.defaultTtlSecs
(60s by default) unless the route sets s-maxage or a non-zero max-age
(RARI-23). by @skiniks

### 🐛 Bug Fixes

- clean up styling after rule removal/change (#440) by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/...@rari/font@0.18.0
