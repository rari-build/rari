## [rari@0.19.1] - 2027-01-01

## Highlights

- **Fix: `matcher` now works in every proxy.** Some `proxy.ts` files are turned into static rules at build time, and the rest run as JavaScript. `matcher` didn't work in the JavaScript ones. If your proxy uses `matcher`, please upgrade.
- **Fix: proxy redirects are no longer dropped.** In 0.19.0, if a proxy mixed a simple redirect with one behind a helper function, the second could be ignored and the page returned a 404. An early `return` could be ignored too. Those proxies now run as JavaScript, so every rule counts.
- **Fix: `rari` and `@rari/font` install together again.** Installing the latest version of both failed with an `ERESOLVE` error.
- **Workers follow your traffic:** in production, rari still starts with one worker per CPU core, up to 8. It now stops the ones that haven't been needed for two minutes, and starts them again when requests begin to wait. Quiet workers also give back memory they no longer use. See [Rendering workers](https://rari.build/docs/getting-started/deploying#rendering-workers).
- **Smaller pages:** in our test app, first-load JavaScript went from 105 KB to 88 KB, and a cached page from 48 KB to 39 KB.
  - `rari build` now compresses assets ahead of time with Brotli and zstd.
  - Cached pages are sent in the smallest form the browser accepts.
  - Streamed pages are now compressed too.
  - npm packages and `rari/image` load only on pages that use them.
- **Live updates in `rari dev`:** editing a client component, or a plain file it imports, now updates the open page and keeps its state. The server's HTML updates too, so a reload no longer causes a hydration mismatch. You can also add a client component, or switch a file to `'use client'` and back, without a restart.
- **Fix: client components can import through other files.** The build failed when a `'use client'` file reached a plain file through another plain file, or through an `index.ts` that re-exports it.
- **Fix: links to a section of a page.** The browser now handles links like `#install` itself. New pages start at the top, and going back while a page is loading takes you to the right place.
- **Fix: `rari dev` when installed from npm.** rari's client code could load twice and crash the page.
- **Fix: layout styles are no longer sent twice,** and adding or removing a stylesheet in a layout shows up in `rari dev` without a restart.
- **Fix: the server stops when `rari dev` is killed,** instead of staying behind in the background.
- **Smaller binaries:** about 1.5 MB less JavaScript is built into each one.

## Behaviour Changes

Nothing here should need a code change, but you might notice:

- **Some proxies now run as JavaScript:** this is a little slower than static rules, and only affects proxies that could give wrong results before. The build warns you when the way a path check is written is the only reason.
- **Section links follow your CSS:** they used to always scroll smoothly. Now they jump straight there unless your CSS sets `scroll-behavior: smooth` on `html`.
- **The number of workers changes with traffic:** to keep a fixed number running, set `jsPoolSize` in the plugin options, or `RARI_JS_POOL_SIZE` when you deploy.

### 🚀 Features

- add benchmarks for request handling and module parsing by @skiniks
- *(proxy)* redirect enterprise and sponsorship paths to partners page by @skiniks
- *(proxy)* implement static rules extraction and enhance proxy analysis tests by @skiniks
- *(proxy)* add URLPattern support and enhance proxy analysis by @skiniks
- *(runtime)* adapt the worker pool to traffic by @skiniks

### 🐛 Bug Fixes

- *(proxy)* read config matchers from the parsed proxy file by @skiniks
- *(proxy)* run configs with an inherited matcher as JavaScript by @skiniks
- *(vite)* stop serving layout CSS twice by @skiniks
- honour refused encodings and keep conditional CSS layers by @skiniks
- vary streamed responses by encoding and load new layout CSS in dev by @skiniks
- *(dev)* stop the server when rari dev or Vite is killed by @skiniks
- *(vite)* parse layered imports and unterminated layer statements by @skiniks
- *(vite)* avoid exponential backtracking on CSS comments by @skiniks
- *(dev)* update layout stylesheet links when imports change by @skiniks
- *(ci)* install cargo-nextest and update Rust test command by @skiniks
- *(dev)* refresh layout stylesheets in order and after deletes by @skiniks
- *(dev)* load rari's client runtime once when installed from npm by @skiniks
- *(router)* let the browser handle links to a section of the page by @skiniks
- *(router)* start new pages at the top and keep section links on the site by @skiniks
- *(router)* cancel a loading page when going back to a section by @skiniks
- *(router)* restore the page and its layout when going back mid-navigation by @skiniks
- *(router)* keep abandoned pages out of the restored route cache by @skiniks
- *(router)* ignore replaced pages when going back by @skiniks
- *(vite)* keep files that client components import indirectly in the browser bundle by @skiniks
- *(vite)* track client imports as they change by @skiniks
- *(cli)* limit memory when compressing assets by @skiniks
- *(vite)* load npm packages only with the components that use them by @skiniks
- *(vite)* respect chunk groups added by later plugins by @skiniks
- *(dev)* update the open page when client code changes by @skiniks
- *(dev)* keep server HTML and component state in sync with edits by @skiniks
- *(dev)* update open pages when components switch to client code by @skiniks
- *(dev)* keep client components pending until the server loads them by @skiniks
- *(runtime)* close gaps in the adaptive worker pool by @skiniks
- *(runtime)* keep half-rebuilt workers out of the pool by @skiniks
- update optional dependencies to version 0.19.1

### 💼 Other

- Merge remote-tracking branch 'origin/main' into precompress-assets by @skiniks
- Merge remote-tracking branch 'origin/main' into precompress-assets by @skiniks

### 🚜 Refactor

- streamline encoding selection and enhance plugin hook filters by @skiniks

### 📚 Documentation

- add release notes for 0.19.1 by @skiniks

### ⚡ Performance

- *(vite)* remember which files are client components when tracing imports by @skiniks
- send smaller assets and cached pages by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.19.0...rari@0.19.1
## [rari@0.19.0] - 2026-12-30

## Highlights

- **Fix: `use cache` could show one visitor's data to another.** This affects apps with `experimental.useCache` turned on. If yours is one of them, upgrade `rari` and `@rari/use-cache` together. In 0.15.0 to 0.18.4 it could happen when:
  - a `'use cache'` or `'use cache: remote'` function read `cookies()` or `headers()`. The first visitor's result was stored and served to everyone.
  - a `'use cache: private'` function read `headers()`. Visitors who sent no cookies shared one result.
  - a cached function received a class instance or JSX. Different values could count as the same argument, so a call could return the result of an earlier one.
- **Fix: image `remotePatterns` could be bypassed.** `*.example.com` also matched names like `evilexample.com`, and an allowed hostname could point the server at a private address on your network. Wildcards now match only `example.com` and its subdomains, and private addresses are refused.
- **Fix: an exposed dev server could run code sent by others.** If you made the Vite dev server reachable from your network, for example with `--host`, anyone who could reach it could run code on your machine. rari's code-loading endpoints now accept only requests from its own Vite plugin.
- **Fix: a fake `Host` header could change a cached page's links.** Without `origin` set, one request could put another site's address in the `og:url` and preview images served to later visitors. Cached pages are now kept separately for each host.
- **Fix: old data could come back after a revalidation.** A cached function or page that read its data just before `revalidateTag`, but finished after it, could store the old value and keep serving it. Those results are now thrown away.
- **`use cache` works in more places:** arrow functions, methods and functions inside other functions can now be cached, and the outer variables they use are part of the cache key. When a call can't be cached, the server logs a warning that says why.
- **Old values are refreshed in the background:** after `revalidate` passes, the next call gets the old value right away while rari computes a new one. After `expire`, callers wait for a new value. A cached page is never kept longer than the data in it.
- **Share caches between servers:** the page, layout, fetch, image and Open Graph caches can now live in Redis, so a page rendered by one server is served by the others, and `revalidateTag` reaches all of them. See [Sharing caches between servers](https://rari.build/docs/getting-started/deploying#sharing-caches-between-servers).
- **Bring your own cache store:** write a handler with five methods, name it in `cache.handlers`, and use it for any of those layers or for `'use cache: remote'`. See [Custom cache handlers](https://rari.build/docs/getting-started/deploying#custom-cache-handlers).
- **`rari/cache`:** `cacheLife`, `cacheTag`, `revalidateTag`, `revalidatePath`, `updateTag` and `connection` now have a short import. The new [Caching guide](https://rari.build/docs/getting-started/caching) covers all of them.
- **`revalidateTag` refreshes `fetch` too:** responses fetched with `rari: { tags: ['posts'] }` are fetched again after `revalidateTag('posts')`.
- **Faster repeat navigation:** in production, the browser can reuse a page it already loaded for the `stale` time of the cached data in it. Pages that read cookies or headers outside a private function are always fetched again.
- **`React.cache` covers the whole request:** metadata, layouts and the page share results within one request, and never with another.
- **The redb store works with several rendering workers:** before, only the first worker could open the file.
- **Safer Node.js APIs:** sockets keep their buffers alive while reading and writing, native addons run their cleanup when the server stops, and module hooks can no longer load rari's internal modules. The runtime is also updated to `deno_core` 0.415.

## Breaking Changes

The first four only affect apps that use `experimental.useCache`.

- **`cookies()` and `headers()` throw inside shared caches:** this applies to `'use cache'` and `'use cache: remote'`. Read them outside and pass in only the value you need, or use `'use cache: private'`.
- **Private results last for one request:** `'use cache: private'` no longer keeps anything on the server between requests, so the function runs again on each one. To reuse work between requests, move the part that isn't personal into a `'use cache'` function.
- **Directives that were ignored now count:** `'use cache'` on a nested function, arrow function or method used to do nothing, and now caches it. The build now fails if the function isn't `async` or uses `this`, or if the kind is misspelled, such as `'use cache: remtoe'`.
- **Old values can be served after `revalidate`:** a result used to be recomputed before it was returned, after 15 minutes by default. Now calls get the old value, however old it is, until a refresh in the background succeeds. To set a limit, use `expire`, for example `cacheLife({ revalidate: 60, expire: 3600 })`.
- **`cache.layers.fetch` follows its settings:** `handler` and `defaultTtlSecs` used to be ignored there. Check them if you had set them, because `noop` now turns the fetch cache off.
- **Images on private addresses are refused:** the image optimizer no longer downloads from a hostname that resolves to a private or local address, such as an internal CDN or a Docker service, even if `remotePatterns` allows it. Serve those images from a public address or from `public/`.
- **Set `origin` if your servers share a cache:** without it, pages are cached separately for each host, so servers reached at different addresses don't share them. Set `origin` in the plugin options or `RARI_ORIGIN` to your site's public address.
- **`vm` ignores `cachedData`:** `vm.Script` and `vm.compileFunction` always compile from source and set `cachedDataRejected` to `true`, because running edited bytecode isn't safe. Your code still runs.

### 🚀 Features

- implement finalize_all function for proper cleanup of NAPI finalizers by @skiniks
- add cleanup hooks for environment management and enhance async cleanup handling by @skiniks
- add support for posting finalizers in the NAPI addon and enhance finalizer handling by @skiniks
- implement request data isolation for private and shared caches by @skiniks
- implement render cache and enhance caching functionality for nested functions by @skiniks
- enhance render caching and metadata handling by @skiniks
- complete 'use cache: private' and 'use cache: remote' by @skiniks
- share caches between servers through Redis or a custom handler by @skiniks
- add cache module and update imports to use 'rari/cache' by @skiniks

### 🐛 Bug Fixes

- stop serving stale cache entries after a revalidation by @skiniks
- keep fresh cache entries when a stale one is rejected by @skiniks
- keep socket buffers alive while reads and writes use them by @skiniks
- add TLS certificate and key files for secure connections by @skiniks
- refactor finalizer handling to process one at a time and improve cleanup logic by @skiniks
- bundle rari/cache and keep cache handlers out of dev by @skiniks
- give each set of cache handlers its own runtime and queue by @skiniks
- address review findings on request isolation and cache lifetimes by @skiniks
- run cached functions with the values from their call by @skiniks
- follow reassigned helpers and keep router state current by @skiniks
- update dependencies for improved stability and performance by @skiniks
- update oxc and oxc_parser versions, enhance parsing options and transform functions by @skiniks
- update Rust toolchain version and improve V8 snapshot generation process by @skiniks
- harden image fetching, dev server endpoints and page cache keys by @skiniks
- check image hosts behind proxies and escape query text in cache keys by @skiniks
- limit the image host lookup before using a proxy by @skiniks
- update optional dependencies to version 0.19.0

### 📚 Documentation

- add 0.19.0 release notes and ImageResponse image guidance by @skiniks

### 🧪 Testing

- prove the cache freshness and expiry rules with Anneal by @skiniks

### ⚙️ Miscellaneous Tasks

- update Deno crates to deno_core 0.415 by @skiniks
- update dependencies by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.18.4...rari@0.19.0
## [rari@0.18.4] - 2026-12-18

### 🐛 Bug Fixes

- document request handling functions and tests for HTML and wildcard requests by @skiniks
- enhance wildcard document request handling to ignore source paths by @skiniks
- reuse optimized images across builds and stop stale immutable caching by @skiniks
- require dist/client output and tighten image caching by @skiniks
- enhance image optimizer to publish remote versions conditionally and track emitted assets by @skiniks
- refactor disk cache read logic and add source version persistence check by @skiniks
- enhance source version handling and improve caching logic in ImageOptimizer by @skiniks
- update rust crates by @skiniks

### ⚙️ Miscellaneous Tasks

- update TypeScript and related dependencies to version 7.1.2 by @skiniks
- update optional dependencies to version 0.18.4


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.18.3...rari@0.18.4
## [rari@0.18.3] - 2026-12-17

### 🐛 Bug Fixes

- show the new page on navigation when React splits the root layout into chunks by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.18.2...rari@0.18.3
## [rari@0.18.2] - 2026-12-16

## Highlights

- **Nested layouts stay in place when you navigate:** moving between two pages that share a nested layout could make that layout disappear until a reload. It now keeps its DOM and state, including for async layouts and layouts in route groups.
- **`not-found.tsx` shows whenever `notFound()` is called:** calling it after streaming had started, with or without a `loading.tsx`, could crash the page or show a generic error. The nearest `not-found.tsx` now shows, and client-side navigations to these pages return a 404. If streaming has already started on a full page load, the status is still 200 and the page gets a `noindex` tag, because the headers have already been sent.
- **`'use client'` works in route files:** page, nested layout, template, loading and not-found files can now be client components. The root layout must stay a server component, and you get an error saying so if it isn't.
- **Server HTML is hydrated in place:** pages without a Suspense boundary used to be rebuilt from scratch in the browser. Now every server-rendered page keeps its HTML, and `useId` values match between server and client.
- **Faster rendering and first paint:** in our local tests, a large page with a stylesheet went from 4.29 ms to 3.49 ms, and a tiny page from 0.32 ms to 0.23 ms, by no longer re-reading the client head from disk on every request. Requests also go to an idle worker first, and pages rendered on the client no longer wait out React's 300 ms Suspense delay.
- **`rari dev` no longer clashes with other apps:** with ports 3000 or 5173 taken, `rari dev` could load another project's pages or scripts. Each dev server now only talks to the rari server it started, so you can run several projects at once.
- **No more false hydration warnings in dev:** rari no longer reformats HTML in development, which added whitespace that React reported as a mismatch.
- **`Cross-Origin-Opener-Policy` is no longer sent by default:** it made browsers switch processes on a first visit, which delayed first paint. If your app needs cross-origin isolation (for example, for `SharedArrayBuffer`), set `Cross-Origin-Opener-Policy: same-origin` yourself, in `proxy.ts` or at your CDN.
- **`rari dev` doesn't use port 3000 for the rari server any more:** it uses a free port chosen by the system. Your app is still served by Vite, on 5173 by default. If you have tools that call the rari server directly, set `PORT=3000` to keep the old port. `rari start` still defaults to 3000.
- **`RARI_RSC_HTML_CACHE_TEMPLATE` is now `RARI_HTML_SHELL_CACHE_TEMPLATE`:** the old name is ignored, so rename it if you set it.
- **Renamed exports in the `rari` Rust crate:** `RscRenderer` is now `RenderEngine`, and `RscHtmlRenderer` is now `HtmlShell`. This only affects Rust code that uses the crate directly.

### 🐛 Bug Fixes

- hydrate server HTML in place and speed up rendering by @skiniks
- enhance layout matching logic and add tests for dynamic routes by @skiniks
- keep nested layouts on navigation and show not-found pages reliably by @skiniks
- improve port handling and error reporting in server port management by @skiniks
- enhance server port management with improved options and error handling by @skiniks
- improve server port handling and enhance test coverage for RariDevServer by @skiniks

### 💼 Other

- Refactor Rari server port handling and introduce RariDevServer class by @skiniks

### 🚜 Refactor

- align renderer names with React and remove dead streaming code by @skiniks

### ⚙️ Miscellaneous Tasks

- update optional dependencies to version 0.18.2


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.18.1...rari@0.18.2
## [rari@0.18.1] - 2026-12-14

### 🐛 Bug Fixes

- *(render)* pass route data to compositions run outside the request scope by @skiniks

### ⚙️ Miscellaneous Tasks

- update rari versions to 0.18.1


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.18.0...rari@0.18.1
## [rari@0.18.0] - 2026-12-14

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
- [**breaking**] use every CPU core by default; fix cross-visitor page cache leak by @skiniks
- *(render)* stream pages whose Suspense boundaries are still pending by @skiniks
- *(cli)* implement platform binary check and update node version validation by @skiniks
- implement revalidation mechanism for server actions and cache management by @skiniks
- enhance route cache revalidation and add tests for server actions by @skiniks
- refactor server action handling and revalidation logic by @skiniks
- update action refresh logic and modify test paths for server actions by @skiniks
- implement discardActionResult functionality and enhance action result handling by @skiniks
- enhance module analysis and inline server action handling by @skiniks
- enhance module analysis to support type-only imports and improve import handling by @skiniks
- *(cli)* [**breaking**] make the rari binary self-sufficient so `rari start` execs it (#439) by @skiniks

### 🐛 Bug Fixes

- *(runtime)* address review findings and restore Deno.watchFs by @skiniks
- *(runtime)* harden fs watching and redact fetch error spans by @skiniks
- *(runtime)* redact percent-encoded signed params; test nested watches by @skiniks
- *(runtime)* add missing Windows dependencies for enhanced functionality by @skiniks
- *(runtime)* update cached fetch response handling for content-type detection by @skiniks
- *(perf)* remove the 10 ms JS polling wait and slow per-request Brotli by @skiniks
- *(compression)* use per-request levels for the cache fill on a miss by @skiniks
- address PR review and build @rari/font for e2e by @skiniks
- don't cache metadata collected after a failed layout lookup by @skiniks
- *(actions)* keep each action's Flight bytes in its own slot by @skiniks
- *(runtime)* recheck the slot after storing binary RSC bytes by @skiniks
- fix(use-cache): honor zero TTLs, keep stores consistent, stricter
plain-data check

- The shared Rust store treated a TTL of 0 as "never expires"; a finite
  TTL <= 0 now removes the key and stores nothing, matching the
  in-memory store it replaces.
- isPlainData requires every array index to be present and rejects
  arrays with extra or symbol keys, which JSON would change.
- A write clears the key from the other store (shared vs worker-local),
  so read can't return the previous value after a key changes kind.
- Todo fixture: read the session once and reset it to the defaults when
  the stored data is missing or invalid.
- Docs: headers()/cookies() prevent page caching; search parameters
  don't, and tracking parameters are ignored in the cache key. by @skiniks
- *(runtime)* stop idle spinning and bound timer hints by @skiniks
- fix(runtime): settle overlapping chunk reads and bound stream
composition

- Queue waiting reads in the chunk pipe so overlapping read() calls each
  settle in order, and end()/destroy() settle all of them. The flight
  fanout's pull() and ensureSourceComplete() can read the same source at
  once.
- Put an outer timeout on the streaming composition step so a worker
  that blocks synchronously still fails the request through the normal
  cleanup.
- Mark the event loop busy when the idle wait's deadline fires, so the
  periodic re-check polls JS and unref'd timers still run.
- Build the timer-hint queue-limit test without the helper thread, and
  check setImmediate cancellation with a second immediate instead of a
  timer race.

Refs RARI-21 by @skiniks
- *(runtime)* poll timers before timing out request scripts by @skiniks
- *(runtime)* correct import path for RariError in request_scripts by @skiniks
- fix(runtime): keep render state request-scoped and quarantine stuck
composition

- The action encoder cleared capturedElement with `delete`, which
  removed its request-scoped accessor from ~rari. After the first server
  action on an isolate, capturedElement became a plain shared property,
  so concurrent static renders on that worker could read each other's
  element. Clear it by assignment instead, and make the request-scoped
  accessors non-configurable so they cannot be removed.
- When the streaming composition step misses its outer deadline, mark
  its slot unhealthy and flag it for rebuild if the slot still holds
  that runtime, as the pool's request-script path already does. Both
  paths now share JsRuntimePool::quarantine_if_runtime_matches.

Refs RARI-21 by @skiniks
- *(render)* scope form action URL and action-refresh state per request by @skiniks
- *(pool)* quarantine a slot atomically with its runtime check by @skiniks
- *(runtime)* clear script args even when the script fails by @skiniks
- *(runtime)* resolve npm packages the way Node does by @skiniks
- *(render)* parse component props as JSON by @skiniks
- *(render)* harden streamed static renders by @skiniks
- *(render)* fail the response when a streamed render throws by @skiniks
- *(render)* don't show notFound as an error in a streamed page by @skiniks
- *(runtime)* poll the event loop when woken while scripts are pending by @skiniks
- *(cache)* keep disk cache file I/O off the async executor by @skiniks
- *(images)* pre-optimize into the production image cache by @skiniks
- *(cache)* fall back to a temp folder for project paths containing ".." by @skiniks
- *(cookies)* accept fractional and large maxAge values by @skiniks
- *(cli)* fall back to HOST when RARI_HOST is unset in rari start by @skiniks
- *(cli)* explain unsupported Node versions and missing platform binaries by @skiniks
- *(cli)* ensure runCli is called with void for better error handling by @skiniks
- *(cli)* enhance Node version validation and update test cases by @skiniks
- *(font)* emit preload tags and Link header for fonts in server components by @skiniks
- *(font)* improve link target handling and add tests for href encoding by @skiniks
- *(rari)* fail rejected actions, drop dead RSC code, remove action timeouts by @skiniks
- correct string slicing in readExportFromSpecifier and update test cases for export bindings by @skiniks
- refactor slot lease acquisition and enhance runtime handling in JsRuntimePool by @skiniks
- replace unhealthy marking with quarantine for runtime failures in lease management by @skiniks
- *(release)* keep changelogs complete and scoped to each package by @skiniks
- *(windows)* improve timeout handling in WaitForSingleObject by @skiniks
- clean up styling after rule removal/change (#440) by @skiniks
- update @rari/font dependency version and catalog references by @skiniks
- correct dynamic symbol list argument for Linux in build script by @skiniks

### 💼 Other

- Merge remote-tracking branch 'origin/main' into per-core-cost by @skiniks
- Merge remote-tracking branch 'origin/main' into rari-48-typecheck-crate-ts by @skiniks
- prevent unnecessary increments by @skiniks
- add TypeScript configuration file for rari_node by @skiniks
- remove redundant build by @skiniks

### 🚜 Refactor

- *(runtime)* split slim runtime infrastructure from Deno runtime by @skiniks
- *(runtime)* improve thread handle capture and CPU usage calculations by @skiniks
- merge the rari_error crate into rari by @skiniks
- merge the utils module into one file by @skiniks
- refactor: merge duplicated Rust and TypeScript types, share one disk
cache

Rust:
- One RouteFileEntry for route file entries; layout and template entries
  embed it with serde(flatten). Manifest JSON is unchanged.
- ComponentRef replaces TemplateInfo and ErrorBoundaryInfo.
- The image cache stores OptimizedImage directly, so hits move the bytes
  instead of cloning them.
- SetCookieArgs flattens PendingCookie instead of copying 11 fields.
- ImageCache and OgImageCache wrap one DiskBackedCache with safe SHA-256
  file names and atomic writes. Production folders are scoped by project
  hash and build ID, and both caches detect production through
  Config::is_production().
- Rename the user cache config to CacheSettings, and nest MemoryConfig
  in the runtime CacheConfig.

TypeScript:
- One MetadataFileGeneratorOptions for robots, feed and sitemap.
- RouteFileEntry for route file entries; layouts and templates extend
  it.
- Single definitions of NavigationOptions, ComponentRebuildResult and
  MetadataParams.
- The proxy shares CookieOptions with cookies() and now writes boolean
  sameSite, priority and partitioned.
- DataFetchResult derives from ServerSidePropsResult, and
  SimpleProxyResult from ProxyResult.
- Rename the client registry's ComponentInfo to ClientRegistryEntry, and
  make WindowWithRari Window & GlobalWithRari.

Closes RARI-45
Closes RARI-46
Closes RARI-47 by @skiniks
- update error constructors to use optional parameters by @skiniks
- remove op_read_line_prompt and update prompt handling by @skiniks
- *(prompt)* streamline readLineFromStdinSync and improve byte reading logic by @skiniks
- *(image scanner)* streamline regex handling and improve parsing logic by @skiniks
- update action flight encoding and handling, improve action result management by @skiniks
- load every server component as a real ES module by @skiniks
- load every server component as a real ES module by @skiniks
- load every server component as a real ES module by @skiniks
- fork deno_node and deno_napi into rari_node and rari_napi on oxc by @skiniks
- improve type casting and formatting in constant and process modules by @skiniks
- update dependencies and improve feature flags across multiple Cargo.toml files by @skiniks
- enhance whitespace handling and add tests for non-ASCII types in type_strip function by @skiniks
- replace contains assertions with iter().any for better readability in tests by @skiniks
- *(runtime)* consolidate the client router and remove duplicated RSC glue by @skiniks
- refactor(router-bus): improve global listener management and access
refactor(vite): ensure resolved paths are in POSIX format by @skiniks
- *(runtime)* replace eval-era globals with ES module imports and a componentLoader API by @skiniks
- *(runtime)* remove the SSR rari stub modules (#441) by @skiniks

### 📚 Documentation

- *(cache)* document cache layers and scope of RARI_CACHE_* variables by @skiniks

### ⚡ Performance

- perf(ssr): drop the renderer lock, fewer copies and script tags per
request

- Remove the global renderer lock from the request path (RARI-41): a
  shared RenderPipelines handle (runtime + one-time pipeline loading)
  replaces locking the RscRenderer mutex to clone the runtime or to call
  ensure_*_pipeline; the mutex stays for dev registration and HMR
- Cheaper JS result conversion (RARI-40, partly): native V8 promise
  check, drop the unused property loop, build the type name only on
  errors, move the HTML and Flight strings out of results instead of
  copying them; server actions hand Flight bytes to Rust through
  RscBinarySlot instead of a second script and a base64 round trip
- Group Flight rows into one script tag per flush and escape them in one
  pass (RARI-33); also escape <!-- and U+2028/U+2029, which the old </
  -only escaping let through
- Stop copying the whole document between JS and the socket (RARI-20):
  injectors take the document by value and insert in place, prefix
  checks no longer lowercase the document, rari-client-head.html is read
  once in production, and JS assembles head and payload in one pass
- Tests: hostile-payload e2e (hydration, client navigation, no script
  injection), byte-for-byte equivalence with the old injectors and
  document assembly, RscBinarySlot lifecycle; add /bench/small and
  /bench/table fixture pages

Table page: 19 -> 4 script tags, ~2% less CPU per request; with
jsPoolSize 8, ~5-8% more throughput and ~20% lower p99 under load. HTML
is identical to main outside the Flight tag grouping. by @skiniks
- *(runtime)* cut per-request cost and let workers overlap requests by @skiniks
- *(render)* render with React's Node builds and speed up streaming by @skiniks
- *(render)* keep per-request data out of composition scripts by @skiniks
- *(runtime)* pass per-request values to constant scripts by @skiniks
- transpile render pipeline scripts once per process by @skiniks
- evaluate React vendors into the V8 snapshot by @skiniks
- *(runtime)* fire timer hints on time across platforms by @skiniks

### 🧪 Testing

- *(runtime)* add test for cached fetch handling null body status by @skiniks

### ⚙️ Miscellaneous Tasks

- *(types)* type-check the crate's TypeScript and simplify globals by @skiniks
- *(types)* declare all Deno.core ops in one file by @skiniks
- update dependencies and configurations by @skiniks
- update TypeScript configuration and scripts by @skiniks
- update dependencies and remove signal-hook integration by @skiniks
- drop deno_terminal and unused diagnostics renderer by @skiniks
- simplify color depth logic in BootstrapOptions by @skiniks
- refine color depth logic in BootstrapOptions default implementation by @skiniks
- bump crates by @skiniks
- bump packages by @skiniks
- update rari deps by @skiniks

### ◀️ Revert

- load every server component as a real ES module by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.11...rari@0.18.0
## [rari@0.17.11] - 2026-11-20

### 🚀 Features

- enhance CJS and ESM analysis, improve diagnostics, and update Cargo.toml dependencies by @skiniks
- improve CJS analysis caching logic by @skiniks
- update eviction handling to support multiple pending evictions in navigation by @skiniks
- add pending navigation location reference to commit navigation payload by @skiniks

### 🚜 Refactor

- remove unnecessary reference paths from multiple files by @skiniks
- replace RouteLocation reference with committedNavigationId state in navigation handling by @skiniks

### ⚙️ Miscellaneous Tasks

- update dependencies by @skiniks
- update optional dependencies to version 0.17.11


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.10...rari@0.17.11
## [rari@0.17.10] - 2026-11-16

### 🐛 Bug Fixes

- change Errors to TypeErrors by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.9...rari@0.17.10
## [rari@0.17.9] - 2026-11-12

### 🐛 Bug Fixes

- *(cli)* honour RARI_HOST in rari start by @NotAFlightRisk

### ⚙️ Miscellaneous Tasks

- bump rari crate to 0.17.9 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.8...rari@0.17.9
## [rari@0.17.8] - 2026-10-22

### 🐛 Bug Fixes

- *(cli)* put the shebang back on the rari and create-rari-app bins by @NotAFlightRisk

### ⚙️ Miscellaneous Tasks

- upgrade project crates by @skiniks
- bump rari version to 0.17.8 by @skiniks


### 🆕 New Contributors

- @NotAFlightRisk made their first contribution

**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.7...rari@0.17.8
## [rari@0.17.7] - 2026-10-17

### 🚀 Features

- *(image)* integrate runtime size configuration injection and enhance preload link handling in ImageOptimizer by @skiniks
- *(image)* improve width configuration handling by incorporating default values and add tests for empty configurations by @skiniks

### ⚙️ Miscellaneous Tasks

- update optional dependencies to version 0.17.7


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.6...rari@0.17.7
## [rari@0.17.6] - 2026-10-16

### 🚀 Features

- *(image)* add runtime-config for image size management and update imports by @skiniks
- *(image)* enhance image size configuration with runtime settings and validation by @skiniks

### 🐛 Bug Fixes

- *(image)* responsive srcset for fixed images and wire vite size config by @skiniks

### ⚙️ Miscellaneous Tasks

- update rari to version 0.17.6 and add new image configuration constants by @skiniks
- update optional dependencies to version 0.17.6


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.5...rari@0.17.6
## [rari@0.17.5] - 2026-10-15

### 🐛 Bug Fixes

- restore streaming TTFB by flushing the shell before metadata and compose by @skiniks
- enhance metadata retrieval in rendering fallback logic by @skiniks
- improve error handling and metadata management in streaming layout rendering by @skiniks
- implement streaming page metadata management and enhance error handling in layout rendering by @skiniks

### 🚜 Refactor

- improve metadata handling and streamline rendering process by @skiniks

### ⚙️ Miscellaneous Tasks

- update rari to version 0.17.5 by @skiniks
- update rari and related dependencies to version 0.17.5


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.4...rari@0.17.5
## [rari@0.17.4] - 2026-10-10

### 🚀 Features

- *(flight)* improve unwrapLoadingSuspense and add tests for template-style wrappers by @skiniks
- *(html)* enhance HTML processing with stateful void solidus stripping by @skiniks

### 🐛 Bug Fixes

- *(flight)* align soft-nav loading with Suspense semantics by @skiniks
- *(flight)* enhance route caching logic for valid HTML elements by @skiniks
- *(html)* standardize self-closing tags and improve HTML processing by @skiniks
- *(image)* correct image preloading logic and update preload link format by @skiniks
- *(flight)* simplify hasReadyChild logic and update test for pending client wrappers by @skiniks
- *(html)* revert void-solidus stripping by @skiniks
- *(flight)* show loading.tsx on slow soft navs without warm flashes by @skiniks
- *(flight)* prevent navigation when current ID does not match during hard navigation by @skiniks
- *(flight)* update bodyComplete promise type and handle transition type in tests by @skiniks
- *(error-boundary)* handle AbortError gracefully by returning null instead of setting error state by @skiniks
- *(flight)* add hasPendingServerHole function to detect pending server thenables in flight trees by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.17.4 by @skiniks
- *(rari)* update optional dependencies to version 0.17.4


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.3...rari@0.17.4
## [rari@0.17.3] - 2026-10-08

### 🚀 Features

- soft-nav hollow shells with immediate loading and page view transitions by @skiniks
- enhance layout handling with rari-layout-stamp support by @skiniks
- add regex handling and improve comment skipping in ESM detection by @skiniks
- implement enhanced handling for 'for' statements in ESM detection and improve regex context management by @skiniks
- add support for 'import.meta' in ESM detection and improve HMR cache handling logic by @skiniks
- enhance refetch logic in AppRouterProvider to support expected route and sequence tracking for improved HMR handling by @skiniks

### 🐛 Bug Fixes

- correct header name from "trailers" to "trailer" in Vite server configuration by @skiniks
- keep app-router HMR updates sticky across edits by @skiniks
- enhance ESM detection regex and improve HMR cache handling by @skiniks
- *(runtime)* pick_least_busy raced on stream loads and failed requests by @JuicyBenjamin
- *(cache)* s-maxage governs the host's TTL, as the freshness check already assumed by @JuicyBenjamin
- *(runtime)* improve event loop handling in pump_once function by @skiniks
- *(runtime)* set event_loop_busy flag in error handling by @skiniks
- *(font)* add public URL handling for emitted fonts and enhance font plugin functionality by @skiniks
- *(font)* preserve lastIndex in regex matching for external fonts by @skiniks

### 🚜 Refactor

- update route location handling and improve test assertions by @skiniks
- reorganize server module structure and update component utility paths by @skiniks
- improve script handling and layout composition in rendering by @skiniks
- enhance error handling and improve request context management in rendering by @skiniks
- simplify ESM detection logic and enhance comment handling in component operations by @skiniks
- enhance regex context handling and streamline ESM detection logic by @skiniks
- simplify setup-rust-build-deps action by removing Windows-specific vcpkg-triplet input and related validation, and update fontconfig description for clarity by @skiniks
- *(font)* rename and enhance font URL tracking functionality by @skiniks

### ⚡ Performance

- *(server)* check the static fast tier before routing by @JuicyBenjamin
- *(runtime)* never park the isolate loop on a timed event-loop pump by @JuicyBenjamin

### ⚙️ Miscellaneous Tasks

- update dependencies in Cargo.toml by @skiniks
- *(rari)* update version to 0.17.3 by @skiniks


### 🆕 New Contributors

- @JuicyBenjamin made their first contribution

**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.2...rari@0.17.3
## [rari@0.17.2] - 2026-09-29

### 🚀 Features

- improve handling of fulfilled flight nodes and enhance child element processing by @skiniks
- add resolvePreviousDocument function and refactor flight node handling by @skiniks

### 🐛 Bug Fixes

- enhance flight node handling in the runtime by @skiniks

### 🚜 Refactor

- update PageProps and LayoutProps to interfaces, enhance mergeFlightRefresh handling for nested layout paths by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.1...rari@0.17.2
## [rari@0.17.1] - 2026-09-29

### 🐛 Bug Fixes

- soft-nav chrome, notFound HTML shell, and Image blur stuck state by @skiniks
- improve not-found handling and response caching logic by @skiniks
- strip RSC directives and harden Context, use-cache, and soft-nav merge by @skiniks

### 🚜 Refactor

- streamline metadata handling and improve document head merging by @skiniks
- enhance React component registration and improve directive handling by @skiniks
- enhance React component type handling and improve merge logic by @skiniks
- improve page metadata collection and enhance React component merging logic by @skiniks
- enhance merging logic for React components and improve directive handling by @skiniks
- simplify platform and architecture validation logic by @skiniks
- improve client page handling in merge logic by @skiniks
- enhance server action detection and improve component loading logic by @skiniks
- improve server action detection logic in component loader and enhance test coverage by @skiniks
- remove unused proxy executor and module utilities, streamline server action detection logic by @skiniks
- update Google Fonts integration by replacing generated file with JSON and modifying related scripts by @skiniks

### ⚙️ Miscellaneous Tasks

- update rari package version to 0.17.1 in Cargo.toml and Cargo.lock by @skiniks
- update dependencies


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.17.0...rari@0.17.1
## [rari@0.17.0] - 2026-09-29

### 🚀 Features

- soft-nav layout reuse with document-preserving flight merges by @skiniks
- add to linting configuration and update pnpm workspace by @skiniks
- add environment variable type generation for Vite by @skiniks

### 🚜 Refactor

- streamline action argument validation and enhance API handler structure by @skiniks
- enhance error handling in Flight protocol parsing and improve merge logic for client shells by @skiniks
- improve error handling in Flight protocol and enhance merging logic for nested reuse markers by @skiniks
- update linting configurations and sorting rules for JSON files by @skiniks
- enhance merging logic in Flight protocol to preserve siblings and improve variable collection in Vite transforms by @skiniks
- introduce helper function for member property access and enhance inline server action transformation tests by @skiniks
- remove deprecated rari by @skiniks
- improve HTML element type checking and enhance whitespace handling in inline server action transformations by @skiniks
- remove unused environment type generation and clean up tsconfig includes by @skiniks
- enhance block comment handling in inline server action transformations and improve package manager selection logic by @skiniks
- improve block comment handling in inline server action transformations and add test for named exports preservation by @skiniks
- implement image prewarming and blur placeholder generation in image optimizer by @skiniks
- improve escape sequence handling in string literals and add tests for invalid hex/unicode escapes by @skiniks
- enhance image optimizer with blur placeholder request handling and improve prewarm key management by @skiniks
- improve child node flattening logic in merge-refresh and enhance image blur handling by @skiniks
- enhance flattening logic for nested React nodes and ensure distinct key scoping by @skiniks
- add adaptServerTransformSourceMap function and improve key scoping for nested React elements by @skiniks
- simplify metadata handling in route composer and enhance source map processing in Vite by @skiniks
- improve route composer validation and enhance source map URL handling in Vite by @skiniks
- enhance error handling in script execution and improve source map URL resolution logic by @skiniks
- streamline image prewarm logic by extracting unique source URLs and enhancing blur handling by @skiniks
- optimize image prewarm logic by consolidating URL handling and enhancing blur placeholder integration by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.16.0...rari@0.17.0
## [rari@0.16.0] - 2026-09-23

## Highlights

- **Layout-owned documents:** root layouts own `<html>` / `<body>`. The client hydrates on `document` (no `#root` shell). Production emits `rari-client-head.html` and pulls layout CSS into the Vite client entry.
- **Vite environments for RSC/SSR:** prod, HMR, and metadata emit through Vite `createBuilder` / environment builds with `sharedPlugins: true`. User Vite plugins run on server modules.
- **React 19.3 View Transitions:** soft navigations and loading → content reveals use React’s `ViewTransition` / transition types.
- **`rari/font`:** `rari/font/local` and `rari/font/google` self-host fonts at build time (Capsize fallbacks, subsets/preload, generated Google typings).
- **Static image imports:** `import img from './photo.png'` yields hashed `/assets` URLs and `StaticImageData` for `rari/image`.
- **App icons:** file-convention icons (`favicon`, `icon`, `apple-icon`) resolve into metadata and production assets.
- **Proxy middleware:** `proxy.ts` still authors the middleware; static redirects/rewrites emit `proxy.json` and run in Rust. Path matchers (including optional segments) are supported; JS bundles only when analysis finds runtime logic.
- **Dev DX:** vendored React Refresh runtime, stronger layout CSS / head injection, and HMR fixes for app-router reloads.

## Breaking Changes

- **Node.js:** `engines.node` is now `>=24.21.0` (was `>=22.18.0`). Update local toolchains, Docker images, and host `engines` fields.
- **React:** peers target React **19.3** (`react` / `react-dom` / `react-server-dom-webpack`). Upgrade before relying on View Transitions navigations.
- **Remove `index.html`:** delete project `index.html` and any `#root` mount. The root layout must return `<html>` and `<body>` (include `<head />` when you need a head slot). Client entry is virtual (`virtual:rari-entry-client`); hydration targets `document`.
- **Soft navigation + root layout:** soft navigations expand the root layout like full HTML renders. Keep persistent chrome in a client component under the root layout so it does not remount on every soft nav.

### 🚀 Features

- add static image imports with hashed assets and optimizer resolution by @skiniks
- add rari/font loaders for local and Google fonts by @skiniks
- enhance Google font handling with validation and timeout management by @skiniks
- implement code span masking to ignore font imports in comments and strings by @skiniks
- enhance CSS link injection to ignore hrefs in non-attribute contexts by @skiniks
- implement HTML comment masking and enhance CSS font stack handling by @skiniks
- enhance HTML masking functions to preserve newlines and improve link scanning by @skiniks
- improve HTML attribute value extraction logic and add test for CSS link injection by @skiniks
- enhance HTML tag parsing and link handling in RscHtmlRenderer by @skiniks
- add React 19.3 support with View Transitions and loading-aware navigations by @skiniks
- add fallback mechanism for template component resolution in RouteComposer by @skiniks
- implement navigation transitions and enhance template resolution in app router by @skiniks
- enhance navigation state management and event handling in AppRouterProvider by @skiniks
- add data attribute for navigation transitions and enhance form state handling by @skiniks
- enhance form data handling and improve error resilience in streaming tests by @skiniks
- implement navigation settlement handling in ClientRouter for improved error management by @skiniks
- update ClientRouter to track committed URL for improved navigation state management by @skiniks
- emit proxy.json and apply static rules in Rust without JS by @skiniks
- add support for path matchers in proxy configuration by @skiniks
- enhance path matching capabilities in proxy middleware and add tests for optional parameters by @skiniks
- improve path normalization and matching in proxy middleware, enhance matcher tests for optional parameters by @skiniks
- enhance matcher binding resolution and improve URL handling in navigation by @skiniks
- add support for extracting config objects in proxy analysis and enhance matcher resolution logic by @skiniks
- enhance proxy analysis and navigation handling with improved matcher resolution and string parsing by @skiniks
- enhance regex handling and string decoding in proxy analysis by @skiniks
- improve regex literal recognition and line continuation handling in proxy analysis by @skiniks
- enhance regex literal recognition and line comment handling in proxy analysis by @skiniks
- improve template SSR module key normalization and enhance tests for path resolution by @skiniks
- refactor route component path normalization and enhance matcher extraction logic in proxy analysis by @skiniks
- enhance computed property key handling and runtime enforcement in proxy analysis by @skiniks
- enhance matcher extraction logic to support quoted keys and improve runtime enforcement in proxy analysis by @skiniks
- replace index.html shell with layout-owned document rendering by @skiniks
- refactor RscHtmlRenderer to accept public directory and update related usages by @skiniks
- add find_closing_head_tag utility and refactor head tag injection logic in RscHtmlRenderer by @skiniks
- implement HTML masking functions and enhance head tag handling in RscHtmlRenderer by @skiniks
- enhance CSS asset handling and improve error management in ServerComponentBuilder by @skiniks
- refactor origin validation logic in server actions and enhance MDX content handling by @skiniks
- enhance CSS import handling by preserving absolute paths and stripping bare package imports by @skiniks
- improve CSS import processing by inlining local relative imports and stripping qualified bare package imports by @skiniks
- enhance CSS import processing by extracting and applying layer, supports, and media qualifiers during local import inlining by @skiniks
- add function to copy MDX content directories, preserving earlier files in case of conflicts by @skiniks
- refactor head tag scanning and client head generation for improved HTML rendering by @skiniks
- refactor RouteComposer to separate nested and root layout handling, and introduce error boundary wrapping for improved error management by @skiniks
- implement app icon management with resolution and injection into metadata for improved routing and rendering by @skiniks
- enhance rendering with improved metadata handling and Vite integration, including new metadata head component and refactoring of HTML generation functions by @skiniks
- improve error handling in rendering and warmup processes, including cancellation tracking and enhanced metadata validation by @skiniks
- refactor layout rendering and route composition to support expanded root layouts and improve error handling in metadata injection by @skiniks
- add display_server_url function to format server addresses and improve startup message clarity with tests for loopback and non-loopback IPs by @skiniks
- enhance Vite integration with new React Refresh runtime and layout CSS handling, improving development experience and client-side rendering by @skiniks
- enhance error handling in RouteComposer by introducing try-catch for layout component rendering and updating tests to validate error boundaries by @skiniks
- enhance rendering logic by adding format_vite_origin_host function for better host formatting and improving request handling in Vite integration by @skiniks
- add color attribute to icon descriptors and improve layout CSS import handling in Vite integration by @skiniks
- add plugin to silence React directive logs and update build configurations by @skiniks

### 🐛 Bug Fixes

- update template string syntax in test for CSS link injection by @skiniks
- correct template string syntax in RouteComposer tests by @skiniks
- prevent unnecessary navigation processing by adding a guard clause in ClientRouter by @skiniks
- update handleSameRouteNavigation and error handling to ensure consistent URL management and event emission in ClientRouter by @skiniks
- update proxy initialization to return errors for missing rari package and executor by @skiniks
- update condition for injecting flight in streaming_fizz to include headPending check by @skiniks
- ensure HTML comments are masked correctly during head scanning in rendering functions by @skiniks
- enhance error handling in layout rendering by ensuring captured elements are properly validated and updating timeout settings in streaming tests by @skiniks
- restore app-router HMR reload and cross-origin refetch by @skiniks
- restore app-router HMR emit for Rust runtime by @skiniks
- update error message for useCacheTransform to include remote cache requirement by @skiniks

### 🚜 Refactor

- update import statement handling to track ranges and improve removal logic by @skiniks
- streamline error boundary handling in RouteComposer and update image rendering logic by @skiniks
- remove client_component_id from TemplateInfo and related usages by @skiniks
- improve form state management and error handling in navigation components by @skiniks
- streamline proxy initialization and enhance redirect handling by @skiniks
- enhance error handling in proxy manifest loading and initialization by @skiniks
- streamline layout rendering logic in RouteComposer by removing unnecessary try-catch and fallback mechanisms, enhancing clarity and performance by @skiniks
- consolidate shared path, metadata, and Vite plugin helpers by @skiniks
- improve process handling and cleanup logic in navigation and request processing by @skiniks
- improve metadata module handling with dynamic file creation and cleanup by @skiniks
- unify error handling across modules by replacing Error.isError with isError utility by @skiniks
- streamline navigation error handling and URL parsing logic by @skiniks
- simplify promise resolution and improve URL parsing consistency in navigation by @skiniks
- enhance history key generation and update Rari version retrieval in layout by @skiniks
- add clearCompiledProxyPatterns function and invoke it during ProxyExecutor initialization by @skiniks
- enhance file resolution logic and add tests for directory imports by @skiniks
- remove route info handling and related components by @skiniks
- clean up unused code and improve configuration by @skiniks
- remove unused Clippy lint attribute and improve test assertions by @skiniks
- update component reload logic to handle unchanged states by @skiniks
- make Vite environments authoritative for RSC/SSR emit by @skiniks
- enhance CSS handling and server asset resolution by @skiniks
- streamline CSS asset handling by @skiniks
- update RSC entry emission to support code splitting options by @skiniks
- improve layout CSS handling and binary asset support by @skiniks
- simplify server build plugin by removing unused hot update logic and unnecessary variables by @skiniks
- enhance project root handling in HMR and server components by @skiniks
- update react refresh runtime script with upstream source links and metadata by @skiniks
- update project root references in Vite builder and cleanup logic by @skiniks
- standardize linting catalog references and update package dependencies by @skiniks
- enhance buildStart logic to support asynchronous cache retrieval in Vite plugin by @skiniks
- own page ViewTransition nesting in the layout composer by @skiniks
- streamline suspense handling and update view transition logic by @skiniks
- modify stale content handling to return undefined instead of current reference by @skiniks
- migrate utility functions to dedicated modules and update import paths by @skiniks
- implement view transitions configuration and detection logic by @skiniks
- remove view transitions configuration and simplify layout rendering logic by @skiniks
- enhance layout rendering by introducing SiteNav component and updating soft navigation tests by @skiniks

### 🧪 Testing

- add unit test for deduplication of unquoted CSS link hrefs with query strings by @skiniks

### ⚙️ Miscellaneous Tasks

- bump dependencies and harden image and Google Fonts tooling by @skiniks
- update Rust toolchain version in CodSpeed workflow and improve state management in AppRouterProvider by @skiniks
- update dependencies across multiple packages including async-compression, clap, and pnpm to latest versions for improved stability and features by @skiniks
- update Node.js version requirements across documentation and configuration files to >=24.21.0 by @skiniks
- update dependencies by @skiniks
- prepare 0.16.0 with release notes and StyleX e2e by @skiniks
- update lru dependency to 0.18.5 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.17...rari@0.16.0
## [rari@0.15.17] - 2026-09-02

### 🐛 Bug Fixes

- add support for react-compiler-runtime in SSR by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.16...rari@0.15.17
## [rari@0.15.16] - 2026-08-31

### 🚀 Features

- *(AppRouterProvider)* implement pending scroll resolution logic and tests by @skiniks
- *(path-validation)* add build_vite_dev_module_url function for safe Vite module URL construction and validation by @skiniks
- *(image-cache)* implement atomic file writing and enhance cache directory permissions by @skiniks
- *(react-compiler)* enhance plugin functionality and improve debounce handling in ClientRouter by @skiniks
- *(path-validation)* enhance path validation and directory handling with new utility functions by @skiniks
- *(path-validation)* refactor path validation logic and enhance directory creation with safety checks by @skiniks
- *(ClientRouter)* add ClientRouter component and integrate HMR failure handling; enhance AppRouterProvider with navigation payload management by @skiniks

### 🐛 Bug Fixes

- *(AppRouterProvider)* change initialPayload element property from optional to required by @skiniks

### 🚜 Refactor

- *(AppRouterProvider)* enhance scroll behavior management with useLayoutEffect by @skiniks
- clean up oxlint comments across multiple files for consistency and clarity by @skiniks
- improve oxlint comments for clarity and consistency by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update package versions and improve eslint rules by @skiniks
- *(dependencies)* update package versions by @skiniks
- *(dependencies)* update various crate versions by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.15...rari@0.15.16
## [rari@0.15.15] - 2026-08-24

### 🐛 Bug Fixes

- *(vite)* resolve react/compiler-runtime when aliasing react by @skiniks
- *(vite)* improve handling of React alias resolution and error management by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.14...rari@0.15.15
## [rari@0.15.14] - 2026-08-24

## Highlights

- **Optional Oxc React Compiler:** set `rari({ compiler: true })` (or pass compiler options) to run experimental native React Compiler on the client via `oxc-transform-react`. React 19 only (`react/compiler-runtime`). Install the optional peer: `pnpm add -D oxc-transform-react`.
- **Cache budgets and keys:** fetch/module caches honor a shared `cache.maxBytes` budget with correct eviction accounting; HTML cache TTL follows `Cache-Control` `max-age` / `s-maxage`; tracking query params are stripped from HTML cache keys (and render `searchParams`).
- **redb `'use cache'` remote storage:** expired gets no longer panic on open page refs, and a concurrent refresh cannot be deleted by a stale expiration cleanup.

## Breaking Changes

- None.

### 🚀 Features

- *(vite)* add optional oxc React Compiler via rari({ compiler }) by @skiniks

### 🐛 Bug Fixes

- *(redb)* drop read AccessGuard before removing expired entries by @skiniks
- *(redb)* avoid deleting refreshed entries on expired-get cleanup by @skiniks
- *(react-compiler)* enforce React 19 runtime module regardless of target and clean up related tests by @skiniks

### 🚜 Refactor

- *(cache)* improve fetch cache management by introducing a state structure and enhancing byte budget calculations by @skiniks

### 🧪 Testing

- *(cache)* add tests for byte accounting and query parameter filtering in cache management by @skiniks

### ⚙️ Miscellaneous Tasks

- *(config)* enhance runtime and cache configurations, adding max bytes and default TTL settings by @skiniks
- *(dependencies)* update various package versions in Cargo.lock and Cargo.toml files by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.13...rari@0.15.14
## [rari@0.15.13] - 2026-08-15

### 🚀 Features

- *(csp)* add frame-src and embedder-policy to CspConfig with default handling by @skiniks
- *(cache)* implement cache expiration logic with freshness check and update cached_at timestamp by @skiniks

### 🐛 Bug Fixes

- *(tests)* update CSP test to assert frame_src as an empty vector and enhance cache response handling with observed entry removal by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* bump rari package version to 0.15.13 by @skiniks
- *(dependencies)* update optional dependencies to version 0.15.13 across all platforms and adjust pnpm workspace configuration by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.12...rari@0.15.13
## [rari@0.15.12] - 2026-08-13

### 🚀 Features

- *(gradient)* enhance hex color parsing to support shorthand formats and add corresponding tests by @skiniks
- *(renderer, gradient)* add validation for hex color strings and implement tests for invalid inputs by @skiniks
- *(renderer, gradient)* improve hex color parsing by rejecting repeated hash prefixes and add tests for validation by @skiniks

### 🚜 Refactor

- *(patch-flight-browser-client)* remove fixRolldownDoubleDollarProperties function, update imports and enable minification by @skiniks
- *(cache)* remove unnecessary #[expect] attribute from CacheHandler trait by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update async-trait to 0.1.92, thiserror to 2.0.20, and various other package versions by @skiniks
- *(dependencies)* bump rari package version to 0.15.12 by @skiniks
- *(dependencies)* update optional dependencies to version 0.15.12 across all platforms by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.11...rari@0.15.12
## [rari@0.15.11] - 2026-08-12

### 🚀 Features

- *(svg)* enhance JSX to SVG conversion by adding style serialization and layout-only style filtering by @skiniks

### 🚜 Refactor

- *(svg)* rename layout style function to reflect SVG presentation styles and update filtering logic by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* bump rari to version 0.15.11 by @skiniks
- *(dependencies)* update rari and related packages to version 0.15.11 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.10...rari@0.15.11
## [rari@0.15.10] - 2026-08-11

### 🚀 Features

- *(config)* add support for server origin configuration and enhance base URL handling by @skiniks

### 🐛 Bug Fixes

- *(cache)* add #[expect] attribute to suppress clippy warning for async_trait methods by @skiniks
- *(vite)* enhance origin handling by introducing env variable support and improving whitespace trimming by @skiniks
- *(tests)* update assertions to use `assert_eq!` and `assert_ne!` for better clarity in cache and request context tests by @skiniks

### 🚜 Refactor

- *(config)* improve origin handling by trimming whitespace and updating tests for base URL resolution by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* bump rari to version 0.15.10 by @skiniks
- *(dependencies)* update optional dependencies to version 0.15.10 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.9...rari@0.15.10
## [rari@0.15.9] - 2026-08-08

### 🚜 Refactor

- replace useRef with useState for tracking previous values in various components by @skiniks
- improve component state management and enhance accessibility in SearchBar and Sidebar components by @skiniks

### 🧪 Testing

- *(rust)* standardize unit tests under mod tests by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.15.9 by @skiniks
- *(dependencies)* update @rari/use-cache and related packages to version 0.15.9 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.8...rari@0.15.9
## [rari@0.15.8] - 2026-08-05

## Highlights

- **More reliable Vite RSC transforms:** client-import rewrites no longer depend on fragile regex. Both the Vite plugin and server component builder use lexer/import spans, so multi-line, aliased, combined, and namespace `'use client'` imports are rewritten correctly instead of silently bundling client code into the server graph.
- **Inline `'use server'` actions:** registration covers export-default and arrow forms, preserves type-only imports, and collects export names accurately (including `export * as` / multi-export client stubs) so actions register once and stay wired through Flight.
- **Faster HMR for server components:** re-registration is scoped to the changed component and its transitive importers instead of rebundling the full graph on every edit. Shared exponential-backoff health checks replace fixed-interval polling.
- **Flight client patch safety:** React browser Flight vendor patches fail loudly on anchor drift (no silent no-ops after React bumps). Vendor bundles stamp exact package versions plus a `versions.json` manifest; CI runs the React ESM bundling step so patch and version agreement stay enforced.

## Breaking Changes

- None.

### 🚀 Features

- *(vite)* enhance client reference handling and inline server actions by @skiniks
- *(vite)* improve inline server action handling and regex updates by @skiniks
- *(vite)* add export name collection and enhance import handling by @skiniks
- *(vite)* enhance export name collection and improve inline server action registration by @skiniks
- *(vite)* enhance handling of type-only imports and improve inline server action registration by @skiniks

### 🐛 Bug Fixes

- *(rsc)* fail loudly on flight client patch drift and stamp vendor versions by @skiniks
- *(vite)* replace regex client-import rewrites with lexer spans by @skiniks

### 🚜 Refactor

- *(server-port)* streamline server port resolution and enhance HMR dependency tracking by @skiniks

### ⚡ Performance

- *(vite)* scope HMR re-registration to affected components by @skiniks

### ⚙️ Miscellaneous Tasks

- *(ci)* add React ESM bundling step to CI workflow and improve error handling in flight browser client patch by @skiniks
- *(dependencies)* update various package versions by @skiniks
- *(rari)* bump version to 0.15.8 in Cargo.toml by @skiniks
- *(dependencies)* update @rari/use-cache and related packages to version 0.15.8 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.7...rari@0.15.8
## [rari@0.15.7] - 2026-07-30

### 🐛 Bug Fixes

- evaluate generateStaticParams under react-server condition by @skiniks
- improve IPC handling in static params evaluation by ensuring process disconnect occurs after message is sent by @skiniks

### 🚜 Refactor

- improve static params evaluation and error handling in Vite plugin by @skiniks
- enhance IPC handling and timeout management in static params evaluation by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update various packages including async-compression, http, napi, and eslint-related packages by @skiniks
- *(dependencies)* update rari to version 0.15.7 by @skiniks
- *(dependencies)* update rari and related packages to version 0.15.7 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.6...rari@0.15.7
## [rari@0.15.6] - 2026-07-26

### 🚀 Features

- *(rari)* add nonce-based CSP, timing-safe revalidation, and security hardening by @skiniks
- *(rari)* add action configuration to server options by @skiniks

### 🐛 Bug Fixes

- *(rari)* ensure constant-time string comparison handles empty inputs correctly by @skiniks

### 🚜 Refactor

- *(rari)* improve constant-time string comparison and clean up nonce handling by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.15.6 by @skiniks
- *(dependencies)* update @rari/use-cache and related packages to version 0.15.6 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.5...rari@0.15.6
## [rari@0.15.5] - 2026-07-23

### 🚀 Features

- add dormant JS runtime pool and shared component load ops by @skiniks
- wire JS pool into streaming and cut Suspense stream latency by @skiniks
- implement request runtime leasing for improved script execution by @skiniks
- enhance action refresh handling and error management by @skiniks
- *(cache)* add get and contains_key methods to StaticFastCache for enhanced access by @skiniks
- *(router)* add static params validation and warning mechanism by @skiniks
- *(cache)* byte budget for the memory cache handler by @adambenhassen

### 🐛 Bug Fixes

- harden JS runtime pool heal/HMR with probe rebuild and atomic swap by @skiniks
- harden pool request leasing and post-swap HMR promote by @skiniks
- harden pool slot leasing and contaminated-slot heal by @skiniks
- make pool slot admission atomic under lease by @skiniks
- retry pool admission across slots and bound request-context setup by @skiniks
- bound batch forwarding timeout and share load admission path by @skiniks
- ensure correct handling of script execution in runtime pool by @skiniks
- enhance error handling in event loop execution by @skiniks
- update type references and enhance error handling in node bootstrap by @skiniks
- correct comment formatting for Deno async_hooks type error by @skiniks
- *(rendering)* treat injected app HTML as literal in root-div injection by @adambenhassen
- *(fetch)* exclude 5xx responses from the shared fetch cache by @adambenhassen
- *(http)* preserve multiple Set-Cookie headers on API and proxy responses by @skiniks
- *(proxy)* improve Set-Cookie handling in API and proxy responses by @skiniks
- *(proxy)* enhance response header management to replace Content-Type and append Set-Cookie by @skiniks
- *(proxy)* improve response header processing for case sensitivity and Set-Cookie concatenation by @skiniks
- refactor react vendor loading after dep bump by @skiniks
- *(react)* update module name normalization in reexport shim source by @skiniks
- *(cache)* cap static_fast_cache to stop unbounded RSS growth by @skiniks
- *(fetch)* treat non-2xx responses as completed fetches in simple path by @adambenhassen
- *(server)* avoid cloning fallback HTML and cover cache-hit status by @skiniks
- *(server)* unify fallback HTML responses and test cache-hit 404 by @skiniks
- *(server)* ignore stale fallback HTML fills after cache clear by @skiniks
- *(server)* keep fallback HTML cache across path revalidation by @skiniks
- *(cache)* cap layout HTML cache TTL at the route's Cache-Control max-age by @adambenhassen
- *(cache)* prefer s-maxage over max-age for the shared-cache TTL by @adambenhassen
- *(cache)* skip layout cache writes for max-age=0 routes by @adambenhassen
- *(runtime)* make JS pool script timeout configurable via env by @skiniks
- *(runtime)* harden JS pool timeout env parsing by @skiniks
- *(cache)* saturate byte accounting, reduce MemoryConfig call-site churn by @adambenhassen
- *(cache)* scope response-cache byte metric to its key prefix by @adambenhassen
- *(cache)* decrement byte counter for entries overwritten by racing inserts by @adambenhassen
- *(cache)* subtract exact removed bytes in clear instead of zeroing counter by @adambenhassen
- *(cache)* report replaced-entry bytes and admission in SetOutcome by @adambenhassen
- *(image)* track serialized bytes in memory accounting by @adambenhassen
- *(cache)* apply max_bytes to the live response memory handler by @skiniks
- *(cache)* honor per-layer maxBytes for all memory handlers by @skiniks
- *(cache)* tighten SetOutcome handling and drop dead image byte mirror by @skiniks
- *(cache)* serialize memory mutations and wire image max_bytes by @skiniks
- *(cache)* guard invalidate paths with the shared mutate mutex by @skiniks

### 🚜 Refactor

- consolidate error handling for event loop failures by @skiniks
- enhance page not found handling and cleanup of global state by @skiniks
- improve request context management and enhance streaming error handling by @skiniks
- *(cache)* implement StaticFastCache for improved cache management by @skiniks

### ⚡ Performance

- *(server)* avoid redundant full-page HTML copy in render path by @adambenhassen

### 🎨 Styling

- *(cache)* rustfmt layout insert_with_tags call site by @skiniks
- *(cache)* rustfmt response and core imports by @skiniks

### 🧪 Testing

- implement Node APIs and builtins with corresponding tests by @skiniks
- *(cache)* add unit test for StaticFastCache to verify entry replacement without count change by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update various package versions by @skiniks
- rename deprecated Atomic::fetch_update to try_update by @adambenhassen
- *(image)* drop unused max_memory_size field by @adambenhassen
- *(rari)* bump version to 0.15.5 in Cargo.toml by @skiniks
- *(rari)* update optional dependencies to version 0.15.5 in package.json and pnpm-lock.yaml by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.4...rari@0.15.5
## [rari@0.15.4] - 2026-07-15

### 🐛 Bug Fixes

- resolve hashed server modules and workspace package imports by @skiniks

### 🚜 Refactor

- simplify path resolution and handler cache management in API routes by @skiniks
- remove unnecessary clone by @skiniks

**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.3...rari@0.15.4
## [rari@0.15.3] - 2026-07-15

### 🐛 Bug Fixes

- resolve prod runtime, SSR, OG, and CSRF issues after 0.15.2 by @skiniks

### 🚜 Refactor

- clean up node_console_scope and enhance module resolution logic in build.ts by @skiniks

### ⚙️ Miscellaneous Tasks

- update optional dependencies to version 0.15.3 by @skiniks

**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.2...rari@0.15.3
## [rari@0.15.2] - 2026-07-14

### ⚙️ Miscellaneous Tasks

- update optional dependencies to version 0.15.2 in pnpm-lock.yaml and pnpm-workspace.yaml by @skiniks

**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.1...rari@0.15.2
## [rari@0.15.1] - 2026-07-13

### 🐛 Bug Fixes

- downgrade rari version from 0.15.1 to 0.15.0 by @skiniks

### ⚙️ Miscellaneous Tasks

- *(workflows)* update release workflow to use Ubuntu 22.04 for Linux targets and adjust file resolution extensions in build script by @skiniks

**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.15.0...rari@0.15.1
## [rari@0.15.0] - 2026-07-13

## Highlights

- **React Flight + Fizz RSC stack:** the runtime renders with official React Server Components: Flight for the RSC payload / client hydration path, and Fizz for HTML SSR and streaming. Wire-format naming and the client Flight bundle are aligned with that model.
- **Server actions on Flight:** actions use React Flight decode/encode end-to-end (`decodeAction` / `decodeReply`, form state, action refresh), with cookie-partitioned response cache keys after mutations.
- Experimental `'use cache'` with a native transform addon, memory/private storage, and remote backends (Redis and redb). Enable with `experimental.useCache` / `experimental.useCacheRemote`. APIs: `cacheLife`, `cacheTag`, `revalidateTag`, `revalidatePath`, `updateTag`.
- Production routing loads a unified `RoutesManifest` (`routes.json`) plus server component manifest; external framework client components such as `rari/image` resolve during SSR.
- MDX component registry via `defineMdxComponents` / `rari/mdx/registry` for shared MDX UI across the app.
- Image usage scanning runs in Rust (faster builds, same CLI surface).
- Dev HTML pretty-printing for local responses.
- Tooling: TypeScript 7 available side-by-side in the workspace catalog; create-rari-app templates target it. Node engine floor is `>=22.18.0`.

## Breaking Changes

- **Server action client entry:** `rari/runtime/actions` is removed. Import `callServer` from `rari/runtime/call-server` (the Vite plugin already injects this for transformed modules).
- **Form action endpoint:** `POST /_rari/form-action` is removed. Progressive enhancement and client actions use `POST /_rari/action` (and page POSTs) on the React Flight action path.
- **Node.js:** `engines.node` is now `>=22.18.0` (was `>=22.12.0`).
- **`'use cache'`:** remains behind `experimental.useCache` / `experimental.useCacheRemote`. Remote storage needs a matching `@rari/use-cache-*` native addon for your platform.

### 🚀 Features

- *(cache)* implement pluggable cache-handler system with memory and disk caching by @jarick
- *(use-cache-transform)* napi-rs addon for 'use cache' directive transformation by @jarick
- *(use-cache-transform)* napi-rs addon for 'use cache' directive transformation by @jarick
- add platform-specific native addon for use-cache-transform by @jarick
- *(module_loader)* implement component-aware version key generation by @skiniks
- use cache remote (Redis) + native addon by @jarick
- *(og-layout)* add space-evenly justify-content alignment option back by @skiniks
- add GitHub action for bundling React ESM vendor files by @skiniks
- *(cache)* implement static cache invalidation and enhance revalidation process by @skiniks
- *(rendering)* enhance RSC flight protocol validation and add tests by @skiniks
- *(config)* enhance environment configuration loading and cache control by @skiniks
- *(rendering)* improve error handling and add fizz chunk helper by @skiniks
- introduce MDX component registry and enhance MDX handling by @skiniks
- add redb backend for use cache remote storage by @skiniks
- add cache storage modules for use-cache by @skiniks
- introduce lazy loading for Deno extensions and enhance module structure by @skiniks
- enhance Deno extensions with new networking and TLS modules by @skiniks
- *(use-cache)* extend runtime parity, revalidation, and headers support by @skiniks
- *(image-scanner)* migrate image-scanner to rari crate from TS by @skiniks
- *(image-scanner)* implement alias regex caching and improve JSX alias processing by @skiniks
- *(server-build)* add support for external client components and improve manifest handling by @skiniks
- *(image-scanner)* add test for default import JSX in JS files and enhance image usage extraction by @skiniks
- *(rari)* enhance SSR client component resolution and streamline error boundary handling by @skiniks
- *(rari)* add type definitions for ErrorBoundaryWrapper in package.json by @skiniks
- *(rari)* implement server manifest loading and enhance routing with new RoutesManifest structure by @skiniks
- migrate from @typescript/native-preview to TypeScript 7 🎉 by @skiniks
- *(rari)* migrate server actions to React Flight protocol by @skiniks
- *(rari)* enhance action handling and form state management by @skiniks
- *(rari)* improve action flight response handling and form state management by @skiniks
- *(rari)* add response cache cookie partitioning and improve cache key generation by @skiniks
- *(rari)* enhance action form state management and request context handling by @skiniks
- *(rendering)* add support for preserving HTML comments containing '>' in pretty-printing by @skiniks

### 🐛 Bug Fixes

- *(core)* emit Cache-Control on static and synchronous render paths by @adambenhassen
- *(use-cache)* correct off-by-one in repoRoot path computation by @jarick
- *(use-cache-loader)* handle missing transformUseCacheModule gracefully by @skiniks
- *(api_routes)* validate HTTP status codes and improve response envelope handling by @skiniks
- *(server)* add vite-server WebSocket route without trailing slash by @skiniks
- *(og-rendering)* add missing text alignment options back by @skiniks
- improve module path resolution and rendering safety checks by @skiniks
- *(config)* trim remote cache URL and validate redis handler by @skiniks
- *(rendering)* enhance error handling in RSC streaming and hydration processes by @skiniks
- correct plugin configuration order in Rari config by @skiniks
- handle inline type imports in MDX component transformations by @skiniks
- clear file resolver cache on hot update to improve MDX handling by @skiniks
- *(use-cache)* address review findings and consolidate RariGlobal access by @skiniks
- *(image-scanner)* enhance JSON parsing with error handling for scanner output by @skiniks
- *(rari)* implement graceful shutdown handling and update dependencies by @skiniks
- *(rendering)* prevent panic in HTML tag parsing for multibyte characters by @skiniks
- *(rust-server)* improve process management for Rust server termination and ensure cleanup on exit by @skiniks
- *(request_context)* update error handling to use internal error for fetch singleflight join failures by @skiniks
- *(request_context)* ensure cleanup disarm is called correctly in request context caching logic by @skiniks

### 💼 Other

- *(use-cache)* add console.error logging to use-cache-transform plugin to diagnose CI cache miss by @jarick

### 🚜 Refactor

- *(runtime)* reorganize factory JS helpers into dedicated directory by @skiniks
- *(rsc)* consolidate RSC action tests into main module by @skiniks
- *(rsc)* reorganize action tests into dedicated module by @skiniks
- *(rsc)* allow disallowed clippy methods in action tests by @skiniks
- *(rsc)* allow additional clippy methods in action tests by @skiniks
- *(rsc)* consolidate RscElement and SuspenseBoundary into main module by @skiniks
- *(rsc)* allow disallowed clippy methods in core rendering tests by @skiniks
- *(rsc)* move parser and core rendering tests into inline modules by @skiniks
- migrate use-cache-transform to optional dependency with lazy loading by @skiniks
- *(cache)* consolidate cache exports and update import paths by @skiniks
- *(cache-wrapper)* move cache-wrapper export to use-cache package by @skiniks
- *(use-cache)* migrate from SHA1 to SHA256 hashing by @skiniks
- extract error and utility modules into separate crates by @skiniks
- *(rendering)* replace to_lowercase() with to_ascii_lowercase() for efficiency by @skiniks
- *(runtime)* remove module reload system and simplify runtime architecture by @skiniks
- *(runtime)* consolidate runtime module structure and simplify http adapter by @skiniks
- *(runtime)* remove http_adapter module and inline request/response handling by @skiniks
- *(server)* reorganize module structure and consolidate utilities by @skiniks
- *(vite)* consolidate proxy handlers and improve request forwarding by @skiniks
- *(transpile)* simplify version placeholder substitution check by @skiniks
- *(transpile)* improve version placeholder check with exact module matching by @skiniks
- *(runtime)* rename DenoRuntime to RariRuntime and reorganize factory module by @skiniks
- *(runtime)* reorganize factory and loader modules with utils submodules by @skiniks
- *(runtime)* rename deno_runtime parameter to js_runtime for clarity by @skiniks
- improve code formatting and consistency across codebase by @skiniks
- enforce workspace lints monorepo-wide, stricter linting rules and improve code quality by @skiniks
- improve code clarity and fix raw string handling by @skiniks
- improve code quality and clarify clippy lint reasoning by @skiniks
- improve path handling and error handling in core modules by @skiniks
- *(runtime)* extract and reuse source extension logic by @skiniks
- simplify redis integration and update dependencies by @skiniks
- *(runtime)* reorganize redis cache as extension module by @skiniks
- *(runtime)* extract redis cache extensions into separate function by @skiniks
- *(redis-cache)* remove async from get_redis_state and update error handling by @skiniks
- *(cache-config)* simplify URL trimming logic and improve readability by @skiniks
- *(config)* simplify URL validation check using method reference by @skiniks
- *(runtime)* migrate js helpers to typescript extension modules by @skiniks
- *(runtime)* revert to handle JsRuntime creation failures with graceful restart by @skiniks
- *(rari)* migrate rari module from JavaScript to TypeScript by @skiniks
- *(rari)* consolidate clippy allow attributes to module level by @skiniks
- *(runtime)* remove JavaScript entry point and consolidate imports by @skiniks
- reapply rustfmt formatting across codebase by @skiniks
- *(streaming)* simplify closure and add import row handling by @skiniks
- *(streaming)* extract boundary update and error handling into helper methods by @skiniks
- *(streaming)* remove unused boundary_rows_map and add error handling by @skiniks
- *(runtime)* migrate remaining extensions from JavaScript to TypeScript by @skiniks
- *(runtime)* improve type safety and correctness across extensions by @skiniks
- *(runtime)* improve type safety for cookie options and server function caching by @skiniks
- *(runtime)* avoid redundant JSON serialization in server function caching by @skiniks
- *(rsc)* flatten module structure and remove promise manager extension by @skiniks
- *(module_loader)* extract dependency extraction logic into utility function by @skiniks
- *(rsc)* extract React Server Components into dedicated workspace crate by @skiniks
- *(rsc)* flatten rendering module structure into main crate by @skiniks
- *(imports)* consolidate and optimize import statements across crates by @skiniks
- *(main)* move unix signal imports into platform-specific block by @skiniks
- migrate to official React Server Components with Fizz SSR by @skiniks
- consolidate absolute imports to relative paths by @skiniks
- *(router)* reorganize metadata route types and imports by @skiniks
- *(rendering)* remove Fizz streaming functionality and related code by @skiniks
- *(runtime)* streamline script execution and enhance timeout handling by @skiniks
- *(runtime)* replace hardcoded NODE_VERSION with deno_node constant by @skiniks
- streamline clippy allow attributes and update string formatting by @skiniks
- convert instance methods to static methods across runtime and rendering by @skiniks
- consolidate clippy attributes and enhance memory pressure constants by @skiniks
- convert mutable renderer references to immutable and optimize workspace configuration by @skiniks
- migrate clippy attributes from allow to expect by @skiniks
- migrate clippy attributes from allow to expect across codebase by @skiniks
- apply use_self clippy lint across codebase by @skiniks
- migrate clippy attributes from allow to expect in server module by @skiniks
- simplify extension trait implementations across runtime modules by @skiniks
- update type aliases for permissions container and improve file loading method by @skiniks
- rename wire format to flight protocol across rendering modules by @skiniks
- streamline rendering and runtime modules by introducing helper functions by @skiniks
- simplify FFI permission handling in AllowlistWebPermissions by @skiniks
- standardize error logging and improve code clarity by @skiniks
- unify logging practices and enhance utility function usage by @skiniks
- transition to asynchronous file operations across server modules by @skiniks
- enhance file existence checks with asynchronous operations by @skiniks
- convert path validation and file operations to asynchronous methods by @skiniks
- streamline rendering and module loading by introducing rsc-references by @skiniks
- remove streaming module and consolidate rendering logic by @skiniks
- enhance rendering and execution context handling by @skiniks
- improve HTML streaming and rendering logic by @skiniks
- enhance rendering logic and error handling by @skiniks
- improve client component error handling and type safety by @skiniks
- enhance HTML rendering and tag management by @skiniks
- streamline hydration utilities and component resolution by @skiniks
- enhance HTML stream management and error handling by @skiniks
- introduce namespace import transformation and client module proxy by @skiniks
- implement module analysis caching and enhance directive handling by @skiniks
- enhance module analysis and HTML import handling by @skiniks
- enhance module analysis and HTML import handling by @skiniks
- improve project context detection and caching mechanisms by @skiniks
- enhance binary spawning and module analysis by @skiniks
- improve module analysis by using original code for caching by @skiniks
- reorganize server structure and introduce new action handling by @skiniks
- reorganize CLI structure and enhance platform detection by @skiniks
- restructure router and vite module organization by @skiniks
- enhance MDX component handling and streamline imports by @skiniks
- introduce isMdxRegistryModuleId function for improved MDX module identification by @skiniks
- rename rari dependencies and update CI workflows by @skiniks
- move component and cache loaders by @skiniks
- *(cache)* move response cache tag merging inside conditional block by @skiniks
- *(cache)* improve async safety in response cache tag merging by @skiniks
- *(cache)* remove redundant pageCacheTags clearing in tag merging by @skiniks
- update import paths to use aliasing by @skiniks
- *(rari)* enhance shutdown signal handling for Unix and Windows platforms by @skiniks
- *(rari)* improve external client component resolution and enhance shutdown signal handling by @skiniks
- *(rari)* improve action script name generation for request context by @skiniks
- *(rari)* rename action script functions for clarity and improve naming conventions by @skiniks
- *(rari)* update file structure and improve import paths for better organization by @skiniks
- *(rendering)* enhance HTML output formatting and introduce pretty-printing for development by @skiniks
- *(rendering)* streamline global state management and improve component registration handling by @skiniks
- *(loader)* simplify global state initialization in loader and fallback module templates by @skiniks
- *(vite)* optimize global state initialization for server components in HMR by @skiniks
- *(rendering)* introduce renderer lock management for safe concurrent access and streamline rendering operations by @skiniks
- *(rendering)* simplify rendering logic by consolidating route rendering methods and improving concurrency handling by @skiniks

### ⚡ Performance

- optimize string allocations and comparisons across rendering pipeline by @skiniks

### 🎨 Styling

- *(api_routes)* suppress clippy disallowed_methods lint in test module by @skiniks
- fix indentation and remove unused imports across codebase by @skiniks

### 🧪 Testing

- *(rsc)* improve renderer test assertions and error handling by @skiniks
- *(path_url)* add comprehensive dot segment and relative path tests by @skiniks

### ⚙️ Miscellaneous Tasks

- consolidate deno_ast features and remove unused DefaultLoadingIndicator by @skiniks
- *(use-cache)* rename crate and package from use-cache-transform by @skiniks
- update dependencies and configuration for use-cache distribution by @skiniks
- *(templates,path-validation)* remove template placeholders and improve test reliability by @skiniks
- *(cargo)* consolidate package metadata to workspace level by @skiniks
- *(dependencies)* update various dependencies and improve project structure by @skiniks
- update dependencies in Cargo.toml files across the project by @skiniks
- refine tokio dependency configurations and update Node.js types in package.json by @skiniks
- refactor RSC-related modules by removing unused code and dependencies, including error handling and flight protocol validation by @skiniks
- simplify test expectations in core layout rendering by removing unused unwrap check by @skiniks
- add path mapping for use-cache module in TypeScript configuration by @skiniks
- streamline build and verification processes by removing conditional checks for use-cache addon by @skiniks
- refactor rendering modules by removing unused functions, updating sanitization logic, and enhancing flight protocol handling by @skiniks
- enhance rendering capabilities by adding Fizz and RSC scripts, improving streaming pipeline checks, and refactoring script loading logic by @skiniks
- enhance runtime operations by adding new node module checks, improving process shim functionality, and refining version placeholder handling by @skiniks
- streamline rendering and runtime processes by removing unused functions, enhancing stream completion handling, and refining error management in script execution by @skiniks
- enhance module loader functionality by adding component ID aliasing and refining component specifier registration by @skiniks
- refine component ID alias handling in module loader by removing redundant alias check and ensuring all aliases are removed from component specifiers by @skiniks
- simplify build scripts by removing redundant clean command by @skiniks
- remove rari_utils crate and move util back to main crate by @skiniks
- refactor rari crate by removing rari_rsc module and integrating its functionality directly into the main crate by @skiniks
- update dependencies in Cargo.toml files to use workspace references and ensure consistent versioning across Deno ecosystem by @skiniks
- update dependencies in Cargo.toml files to use workspace references for improved consistency and alignment with Deno ecosystem by @skiniks
- update justfile and Cargo.toml for consistency, add prepare_binaries tool for building platform-specific binaries and addons by @skiniks
- *(eslint, vite)* disable no-console rule for TypeScript files in bundle-react-esm directory by @skiniks
- *(dependencies)* update various package versions by @skiniks
- *(dependencies)* update various package versions by @skiniks
- *(dependencies)* update @rari/use-cache to version 0.15.0 in package.json and pnpm-lock.yaml by @skiniks


### 🆕 New Contributors

- @adambenhassen made their first contribution

**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.12...rari@0.15.0
## [rari@0.14.12] - 2026-06-16

### 🚀 Features

- *(cli)* add clean command to rari CLI (#218) by @skiniks

### 🚜 Refactor

- *(rsc)* reorganize module structure and rename wire_format to flight by @skiniks
- *(error)* change error metadata type from Option<ErrorMetadata> to Option<Box<ErrorMetadata>> by @skiniks
- *(actions)* move server actions to rsc module by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.11...rari@0.14.12
## [rari@0.14.11] - 2026-06-12

### 🚀 Features

- *(ssr)* implement server-side rendering for client components by @skiniks
- *(ssr)* add support for module imports in RSC rendering by @skiniks
- *(ssr)* enhance server-side rendering with improved error handling and component stubs by @skiniks
- *(module-loader)* add stubs for headers, image, and client components by @skiniks

### 🐛 Bug Fixes

- *(ssr)* render client component children to HTML instead of empty placeholders by @skiniks
- *(ssr)* enhance component loading and rendering logic by @skiniks
- *(ssr)* refine component type checks in rendering logic by @skiniks
- *(ssr)* enhance rendering logic for suspense and client components by @skiniks
- *(ssr)* improve RSC value handling in rendering logic by @skiniks
- *(ssr)* streamline RSC value checks in rendering logic by @skiniks
- *(rendering)* refine RSC string validation logic to support new prefixes by @skiniks
- *(rendering)* update cloneElement logic to handle children props correctly by @skiniks

### 🚜 Refactor

- *(ssr)* centralize RSC children type checks in rendering logic by @skiniks
- *(proxy)* reorganize proxy utilities and introduce new header processing functions by @skiniks
- *(rendering)* simplify suspense handling in RSC logic by @skiniks
- *(module-loader)* streamline stub selection logic for module loading by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.9...rari@0.14.11
## [rari@0.14.9] - 2026-06-11

### 🚀 Features

- *(metadata)* add alternates metadata support for feed generation by @skiniks

### 🚜 Refactor

- *(metadata)* enhance canonical link handling and improve metadata merging logic by @skiniks
- *(router)* reorganize imports and enhance utility functions by @skiniks
- *(server)* streamline server component eligibility checks and enhance file resolution logic by @skiniks

### ⚙️ Miscellaneous Tasks

- add version 0.0.0 to deploy and logger packages, downgrade rari to version 0.14.8 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.8...rari@0.14.9
## [rari@0.14.8] - 2026-06-08

### 🚀 Features

- add Next.js App Router template.tsx (per-segment re-mount) to Rari by @jarick

### 🐛 Bug Fixes

- *(vite-plugin)* update warning suppression for dynamic imports in dist files by @skiniks
- *(rsc)* await renderServerComponent in traverseReactElement for proper async handling by @skiniks
- *(rsc-client-runtime)* disable eslint rule for process global usage by @skiniks

### 🚜 Refactor

- *(routing)* remove deprecated is_layout_ancestor method by @skiniks
- *(vite)* optimize directive utils with char code comparisons by @skiniks
- *(vite)* consolidate directive detection and standardize char code constants by @skiniks
- *(vite)* optimize server component detection and cache html entry imports by @skiniks
- *(rsc)* extract React symbol constants for improved maintainability by @skiniks
- *(rsc)* rename REACT_FRAGMENT_SYMBOL to REACT_FRAGMENT_TYPE for consistency by @skiniks
- *(rendering)* streamline error handling and remove unused components by @skiniks
- *(rendering)* enhance fallback handling and streamline client component registration by @skiniks
- *(rsc)* simplify global suspense initialization and remove unused status response interface by @skiniks
- *(rsc)* enhance async component detection and error handling in traverseReactElement by @skiniks
- *(rendering)* update component rendering to support async operations by @skiniks
- *(error-handling)* streamline error display and improve error boundary logic by @skiniks

### ⚙️ Miscellaneous Tasks

- bump version to 0.14.8 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.7...rari@0.14.8
## [rari@0.14.7] - 2026-06-07

### 🚀 Features

- *(router)* implement route groups and additional paths for layouts by @jarick
- *(router)* add duplicate route detection and support API routes in groups by @skiniks
- *(server-build)* add component export detection for server components by @skiniks
- *(regex)* improve export detection patterns for functions and classes by @skiniks
- *(regex)* refine export detection patterns for better accuracy by @skiniks
- *(regex)* expand const function export pattern to match function declarations by @skiniks
- *(regex)* improve exported const function pattern to match arrow functions with parameters by @skiniks
- *(regex)* refine const export pattern to match arrow functions correctly by @skiniks

### 🐛 Bug Fixes

- *(proxy)* add debug logging when executor not found by @skiniks

### 🚜 Refactor

- improve runtime path resolution across Rust and TypeScript modules by @skiniks
- improve runtime path resolution and internal file detection by @skiniks
- *(cache)* replace custom LRU implementation with lru crate by @skiniks

### 🧪 Testing

- *(http_utils)* add comprehensive content type mapping tests by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.6...rari@0.14.7
## [rari@0.14.6] - 2026-06-04

### ⚡ Performance

- *(server,router)* parallelize cache warmup and optimize route resolution by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.4...rari@0.14.6
## [rari@0.14.4] - 2026-06-03

### 🚀 Features

- add CSS module support for server-rendered pages by @jarick

### 🚜 Refactor

- *(router)* make componentId optional and reorder CSS modules config by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.3...rari@0.14.4
## [rari@0.14.3] - 2026-06-02

### 🐛 Bug Fixes

- reset suspense.currentBoundaryId between renders to prevent async components from returning null during RSC navigation by @jarick

### 🚜 Refactor

- extract suspense type checking into shared utility by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.2...rari@0.14.3
## [rari@0.14.2] - 2026-06-01

### 🐛 Bug Fixes

- Windows path compatibility for tests and Rust path resolver by @jarick
- streaming nested suspense lazy resolution by @jarick

### 🎨 Styling

- *(path)* reformat file_path_to_component_id method by @skiniks


### 🆕 New Contributors

- @jarick made their first contribution

**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.1...rari@0.14.2
## [rari@0.14.1] - 2026-05-26

### 🚀 Features

- *(rsc)* add cache warmup for static routes and update route matching by @skiniks

### 🐛 Bug Fixes

- *(rsc)* await element resolution and wrap state updates in transition by @skiniks
- *(rsc)* handle streaming responses without transition wrapping by @skiniks

### 🚜 Refactor

- *(rsc)* remove unused export regex patterns and simplify manifest by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.14.0...rari@0.14.1
## [rari@0.14.0] - 2026-05-26

### 🚀 Features

- *(server)* remove rate limiting and spam blocking middleware by @skiniks

### 🐛 Bug Fixes

- *(rsc)* handle double-dollar escape sequences and remove redundant escaping by @skiniks
- *(rsc)* escape props values before JSON serialization in wire format by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.12...rari@0.14.0
## [rari@0.13.12] - 2026-05-26

### 🚀 Features

- *(sitemap)* add alias resolution and Vite dev server CORS support by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.11...rari@0.13.12
## [rari@0.13.11] - 2026-05-24

### 🚀 Features

- *(rsc)* optimize non-streaming route rendering with inline RSC payload by @skiniks

### 🐛 Bug Fixes

- *(security)* update COEP header from require-corp to credentialless by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.10...rari@0.13.11
## [rari@0.13.9] - 2026-05-24

### ⚙️ Miscellaneous Tasks

- refactor snapshot generation and consolidate dependencies by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.8...rari@0.13.9
## [rari@0.13.8] - 2026-05-24

### 🚀 Features

- *(runtime)* embed deno_node lazy-loaded sources at compile time by @skiniks
- *(runtime)* embed deno_node lazy-loaded sources at compile time by @skiniks
- *(runtime)* embed V8 snapshot at compile time by @skiniks

### 🐛 Bug Fixes

- add binary runtime initialization check and deployment fixes by @skiniks

### ⚙️ Miscellaneous Tasks

- remove binary runtime initialization check by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.7...rari@0.13.8
## [rari@0.13.7] - 2026-05-23

### 🐛 Bug Fixes

- Remove non-streaming rendering path from layout core renderer by @skiniks
- *(runtime)* resolve V8 isolate slot conflict in deno_node synthetic modules by @skiniks
- *(runtime)* add withFileTypes option support to readdir stub by @skiniks
- *(runtime)* initialize globalThis['~rsc'] object before module assignment by @skiniks

### 🚜 Refactor

- *(runtime)* consolidate module loader stubs and reorganize node initialization by @skiniks
- *(runtime)* simplify module stub generation by @skiniks
- *(runtime)* remove init_napi extension and consolidate napi initialization by @skiniks
- *(runtime)* remove client reference bridge registration by @skiniks

### ⚙️ Miscellaneous Tasks

- refactor release workflow permissions and enhance buffer encoding support by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.6...rari@0.13.7
## [rari@0.13.4] - 2026-05-07

### ⚙️ Miscellaneous Tasks

- *(rari)* downgrade version to 0.13.2 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.3...rari@0.13.4
## [rari@0.13.2] - 2026-04-29

### 🐛 Bug Fixes

- *(rsc)* improve component registration and HMR handling by @skiniks

### ⚙️ Miscellaneous Tasks

- update dependencies to latest versions by @skiniks
- bump rari version to 0.13.2 by @skiniks
- *(rari)* bump rari-binaries to 0.13.2 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.1...rari@0.13.2
## [rari@0.13.1] - 2026-04-24

### ⚙️ Miscellaneous Tasks

- update dependencies and standardize health check endpoint by @skiniks
- update rari version to 0.13.1 in Cargo.toml by @skiniks
- update optionalDependencies to version 0.13.1 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.13.0...rari@0.13.1
## [rari@0.13.0] - 2026-04-21

### 🚀 Features

- *(build, ci)* add rari-win32-arm64 by @Master-Hash

### ⚙️ Miscellaneous Tasks

- update package version to 0.13.0 in Cargo.toml by @skiniks
- update dependencies in pnpm-workspace.yaml by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.12.2...rari@0.13.0
## [rari@0.12.2] - 2026-04-18

### 🐛 Bug Fixes

- *(rsc)* mark Image component as client reference on server by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.12.1...rari@0.12.2
## [rari@0.12.1] - 2026-04-16

### 🐛 Bug Fixes

- *(rsc)* improve client component resolution and simplify external imports by @skiniks
- *(rsc)* simplify default export resolution in React Flight client config by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.12.1 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.12.0...rari@0.12.1
## [rari@0.12.0] - 2026-04-16

### 🚀 Features

- *(rsc)* optimize boundary update streaming with progressive HTML rendering by @skiniks
- *(rsc)* refactor streaming and RSC rendering with React Flight client integration by @skiniks
- *(rsc)* implement hexadecimal row ID encoding for wire format by @skiniks
- *(rsc)* implement hexadecimal row reference parsing and streaming bridge by @skiniks
- *(rsc)* refactor wire format encoding and streaming bridge initialization by @skiniks
- *(rsc)* implement streaming bridge and hexadecimal chunk encoding by @skiniks
- *(rsc)* improve wire format validation and streaming cleanup by @skiniks
- *(rsc)* add export name tracking to component registry by @skiniks
- *(rsc)* enhance client component registration and reference parsing by @skiniks
- *(rsc)* improve client component resolution and error handling by @skiniks
- *(rsc)* add export name tracking to client component loader by @skiniks
- *(rsc)* improve client reference detection and navigation abort handling by @skiniks
- *(router)* simplify navigation handler and fix response URL handling by @skiniks

### 🐛 Bug Fixes

- *(rsc)* normalize path separators in component ID generation by @skiniks
- *(rsc)* normalize path separators in wire format serializer by @skiniks
- *(rsc)* normalize path separators in promise resolver by @skiniks
- *(rsc)* normalize path separators in component registry operations by @skiniks
- *(rsc)* normalize path separators in client component resolution by @skiniks
- *(rsc)* add fallback resolution for non-normalized component IDs by @skiniks
- *(rsc)* normalize path separators in server build component ID resolution by @skiniks
- *(rsc)* improve render generation error handling and simplify test timeouts by @skiniks
- *(rsc)* normalize path separators in component resolution and improve error handling by @skiniks
- *(rsc)* normalize path separators in component registry operations by @skiniks
- *(rsc)* improve component registry cleanup and streaming initialization by @skiniks
- *(rsc)* normalize path separators in dependency graph lookups and fix hex digit validation by @skiniks
- *(rsc)* extract path normalization into reusable method by @skiniks
- *(rsc)* improve component registry cleanup and streaming initialization by @skiniks
- *(rsc)* normalize path separators in dependency graph lookups and fix hex digit validation by @skiniks
- *(rsc)* improve component registry cleanup and hex digit validation by @skiniks

### 🚜 Refactor

- *(rsc)* extract render generation retrieval and import row parsing by @skiniks
- *(rsc)* extract path normalization into reusable normalize_id method by @skiniks

### 🧪 Testing

- *(rsc)* add comprehensive path normalization tests for component registry by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.12.0 by @skiniks
- *(rari)* bump optional dependencies to 0.12.0 by @skiniks

### ◀️ Revert

- back to working state at 55be557f by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.11.0...rari@0.12.0
## [rari@0.11.0] - 2026-04-03

### 🚀 Features

- *(rsc)* implement streaming boundary updates with DOM rendering by @skiniks
- *(cli)* add vite-plus detection and support dual vite/vite-plus usage by @skiniks
- *(rsc)* implement batch promise resolution with concurrent script execution by @skiniks
- *(rsc)* enhance HTML rendering with improved attribute handling and streaming by @skiniks
- *(rsc)* improve error handling and async component rendering by @skiniks
- *(rsc)* improve RSC rendering with better attribute validation and cookie handling by @skiniks
- *(rsc)* optimize streaming boundary rendering and promise handling by @skiniks
- *(rsc)* improve suspense boundary handling and streaming updates by @skiniks
- *(rsc)* improve streaming and promise handling with better serialization by @skiniks
- *(rsc)* improve concurrent script execution and promise handling by @skiniks
- *(rsc)* improve element serialization and attribute handling by @skiniks
- *(rsc)* improve security, accessibility, and HTML rendering by @skiniks
- *(rsc)* improve streaming event handling and boundary content rendering by @skiniks
- *(rsc)* upgrade deno dependencies and improve boundary context handling by @skiniks
- *(rsc)* enhance component context and improve null checks by @skiniks
- *(rsc)* improve boundary handling and payload validation by @skiniks
- *(rsc)* improve suspense boundary handling and navigation state management by @skiniks
- *(rsc)* improve async boundary handling and add circular reference detection by @skiniks
- *(rsc)* improve suspense boundary handling and RSC wire format parsing by @skiniks
- *(rsc)* improve suspense boundary children processing and return structure by @skiniks
- *(rsc)* add stream completion marker to RSC streaming response by @skiniks
- *(rsc)* add cookie validation and RSC fallback rendering by @skiniks
- *(rsc)* add stream completion check to suspense boundary rendering by @skiniks
- *(rsc)* refactor lazy promise resolution with circular reference detection by @skiniks
- *(runtime)* refactor request context management and improve origin validation by @skiniks
- *(rsc)* refactor rendering pipeline with circular reference detection by @skiniks
- *(rsc)* extract lazy promise resolution into dedicated method by @skiniks
- *(rsc)* refactor streaming setup and improve origin validation by @skiniks
- *(rsc)* refactor lazy promise resolution and request context handling by @skiniks
- *(rsc)* refactor stream context handling and improve directive parsing by @skiniks
- *(rsc)* improve cache validation and origin pattern matching by @skiniks
- *(rsc)* refactor request context lifecycle and improve origin validation by @skiniks
- *(rsc)* refactor directive parsing and stream context handling by @skiniks
- *(rsc)* refactor rendering pipeline and improve error handling by @skiniks
- *(rsc)* extract streaming enablement constant and simplify wire format validation by @skiniks
- *(rsc)* strengthen error handling and extract regex keywords constant by @skiniks
- *(rsc)* add streaming disable capability and improve render error handling by @skiniks
- *(rsc)* refactor streaming pipeline and improve error handling by @skiniks
- *(rsc)* refactor rendering pipeline with cleanup handlers by @skiniks
- *(rsc)* implement streaming reference counting for lifecycle management by @skiniks

### 🐛 Bug Fixes

- *(rsc)* update element array length validation for RSC protocol by @skiniks

### 🚜 Refactor

- remove CSRF protection and add search functionality by @skiniks

### 🎨 Styling

- *(rsc)* fix indentation in layout rendering error handling by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.25...rari@0.11.0
## [rari@0.10.25] - 2026-03-26

### 🚀 Features

- *(rsc)* add attribute name validation and refactor HTML escaping by @skiniks
- *(rsc)* enhance HTML rendering security with tag and attribute validation by @skiniks
- *(rsc)* add automatic px unit suffix for numeric style values by @skiniks
- *(rsc)* distinguish boolean HTML attributes from aria/content attributes by @skiniks

### 🐛 Bug Fixes

- *(rsc)* skip non-numeric style values without unit suffix by @skiniks

### 🚜 Refactor

- *(rsc)* revert wire_format serializer to address memory regressions by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.24...rari@0.10.25
## [rari@0.10.24] - 2026-03-25

### 🚀 Features

- *(rsc)* add automatic px unit suffix for numeric CSS values by @skiniks

### 🚜 Refactor

- *(rsc)* consolidate HTML escaping functions and add tag validation by @skiniks
- *(rsc)* improve event handler detection with character-based validation by @skiniks

### ⚡ Performance

- *(rsc)* optimize JSON serialization and HTML rendering by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.10.24 by @skiniks
- *(rari)* bump optional dependencies to 0.10.24 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.23...rari@0.10.24
## [rari@0.10.23] - 2026-03-24

### 🐛 Bug Fixes

- resolve Windows path handling issues in module resolution by @skiniks

### 🚜 Refactor

- *(vite)* extract use client directive validation logic by @skiniks
- *(vite)* reorder comment handling logic in HMR coordinator by @skiniks
- *(vite)* improve comment handling and test organization by @skiniks
- *(vite)* reorder comment skip logic in HMR coordinator by @skiniks
- *(vite)* simplify inline block comment stripping logic by @skiniks
- *(vite)* improve comment stripping and enhance test assertions by @skiniks
- *(vite)* handle incomplete block comments in directive detection by @skiniks

### 🧪 Testing

- *(vite)* add comprehensive unit tests for vite plugin by @skiniks
- *(vite)* add input validation and improve test coverage by @skiniks
- *(vite)* enhance validation and cross-platform path handling by @skiniks
- *(vite)* improve block comment handling and cross-platform paths by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.10.23 by @skiniks
- *(rari)* bump optional dependencies to 0.10.23 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.22...rari@0.10.23
## [rari@0.10.22] - 2026-03-19

### 🐛 Bug Fixes

- *(module-loader)* refactor React stub resolution logic by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.21...rari@0.10.22
## [rari@0.10.21] - 2026-03-19

### 🐛 Bug Fixes

- resolve removed React stub regression by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.20...rari@0.10.21
## [rari@0.10.20] - 2026-03-18

### 🚀 Features

- *(fetch)* add cache tags support to fetch operations by @skiniks

### 🐛 Bug Fixes

- add defensive checks and improve path resolution logic by @skiniks

### 🚜 Refactor

- reorganize deployment and streaming setup code by @skiniks
- consolidate deployment and utility functions by @skiniks
- *(runtime)* consolidate React globals and streaming setup by @skiniks
- *(module_reload)* remove stats and history tracking by @skiniks
- consolidate React globals and improve fetch cache handling by @skiniks
- improve React setup and error handling across runtime by @skiniks
- improve React JSX handling and image optimization logic by @skiniks
- improve JSX handling, fetch caching, and proxy utilities by @skiniks
- *(ClientRouter)* move route ref update before state change by @skiniks
- optimize React JSX handling and image component logic by @skiniks
- add defensive type checks and improve null handling by @skiniks
- consolidate JSX delegate creation and improve component resolution by @skiniks
- improve JSX delegate creation and component ID resolution by @skiniks
- add defensive checks and improve component resolution by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.19...rari@0.10.20
## [rari@0.10.19] - 2026-03-15

### 🚀 Features

- *(rari)* refactor RSC payload handling and suspense management by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.10.19 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.18...rari@0.10.19
## [rari@0.10.18] - 2026-03-14

### 🚀 Features

- *(rari)* optimize RSC payload ref handling and add CLI integration tests by @skiniks
- *(rari)* improve RSC rendering and add CLI utility exports by @skiniks
- *(rari)* improve stale content handling and navigation state tracking by @skiniks
- *(rari)* refactor RSC payload parsing and freshness tracking by @skiniks
- *(rari)* add type safety and improve RSC payload ref handling by @skiniks
- *(rari)* improve component validation and RSC error tracking by @skiniks
- *(rari)* extract and track freshness token from RSC payload by @skiniks

### ⚙️ Miscellaneous Tasks

- *(typescript)* centralize TypeScript configuration by @skiniks
- *(rari)* bump version to 0.10.18 by @skiniks
- *(rari)* bump binary dependencies to 0.10.18 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.17...rari@0.10.18
## [rari@0.10.17] - 2026-03-14

### 🚀 Features

- *(rari)* add error boundary support and expand e2e test coverage by @skiniks
- *(rari)* improve error boundary handling and static file serving by @skiniks
- *(rari)* add client directive to error boundary and improve component ID generation by @skiniks
- *(rari)* add lifecycle management to error boundary component by @skiniks
- *(rari)* remove mount checks and improve use client directive handling by @skiniks
- *(rsc)* improve component rendering and fix edge cases by @skiniks
- *(rsc)* improve component rendering stability and HMR cache handling by @skiniks
- *(rsc)* optimize component rendering with memoized callbacks and lazy content loading by @skiniks
- *(rsc)* improve error handling, promise cleanup, and component rendering by @skiniks
- *(rsc)* improve streaming error format and optimize cache invalidation by @skiniks
- *(rari)* migrate to vite-plus CLI and improve RSC root call handling by @skiniks
- *(rari)* improve RSC payload handling and suspense cleanup by @skiniks
- *(rari)* improve component rendering and async loading by @skiniks
- *(rari)* improve type safety and refactor async component loading by @skiniks

### 🚜 Refactor

- *(rari)* optimize routing and middleware with extracted utilities by @skiniks

### ⚙️ Miscellaneous Tasks

- migrate from tsdown to vite-plus and consolidate build tooling by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.16...rari@0.10.17
## [rari@0.10.16] - 2026-03-12

### 🚀 Features

- *(runtime)* remove suppressions + update to Vite 8 by @skiniks
- *(runtime)* improve export collision detection and skip library component registration by @skiniks
- *(runtime)* add skipGlobalBinding parameter to component registration by @skiniks
- *(runtime)* improve component collision detection and client marking by @skiniks
- *(runtime)* improve client component marking for library components by @skiniks

### 🐛 Bug Fixes

- *(runtime)* handle component registration collisions and library utilities by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.15...rari@0.10.16
## [rari@0.10.15] - 2026-03-11

### 🐛 Bug Fixes

- *(runtime)* improve error handling and safety checks in JS helpers by @skiniks
- *(runtime)* improve component loading and JSON serialization by @skiniks
- *(runtime)* add serialization error handling and safety checks by @skiniks
- *(runtime)* improve component loading safety and JSON serialization by @skiniks
- *(runtime)* improve server action registration safety and namespacing by @skiniks
- *(runtime)* improve server function namespacing and lookup by @skiniks
- *(runtime)* enhance server function resolution and cleanup safety by @skiniks
- *(runtime)* improve module cleanup and component loading safety by @skiniks
- *(runtime)* enhance server function resolution and component cleanup by @skiniks
- *(runtime)* enhance server function registry and error handling by @skiniks
- *(runtime)* improve server function cleanup and error handling by @skiniks
- *(runtime)* improve component path detection and serialization error logging by @skiniks

### 🚜 Refactor

- *(rari)* reorganize main entry point exports by @skiniks
- *(runtime)* restructure JS runtime helpers into modular handlers by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.10.15 by @skiniks
- *(rari)* bump optional dependencies to 0.10.15 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.14...rari@0.10.15
## [rari@0.10.14] - 2026-03-10

### 🚜 Refactor

- *(rsc)* replace double underscore globals with bracket notation by @skiniks
- *(rsc)* replace double underscore globals with tilde by @skiniks
- *(rsc)* reorganize global namespace under ~rari object by @skiniks
- *(rsc)* deduplicate rsc namespace initialization and improve suspense handling by @skiniks
- *(rsc)* simplify client components namespace access by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.13...rari@0.10.14
## [rari@0.10.13] - 2026-03-07

### 🐛 Bug Fixes

- *(runtime)* update keyseq timeout to use Option type by @skiniks
- *(runtime)* downgrade libc and simplify interrupt handling by @skiniks
- *(runtime)* remove WindowResized from readline error handling by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.12...rari@0.10.13
## [rari@0.10.12] - 2026-03-06

### 🐛 Bug Fixes

- *(cli)* improve main module detection for esm entry points by @skiniks
- *(cli)* improve main module detection by @skiniks
- *(cli)* resolve symlinks in module detection by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.11...rari@0.10.12
## [rari@0.10.11] - 2026-03-04

### 🐛 Bug Fixes

- *(cli)* simplify bun package executor to use bunx directly by @skiniks
- *(cli)* improve cross-platform spawn handling by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.10...rari@0.10.11
## [rari@0.10.10] - 2026-03-01

### 🚀 Features

- *(fetch-cache)* add timeout option to global fetch configuration by @skiniks

### 🐛 Bug Fixes

- *(cli)* improve bun package executor handling for cross-platform compatibility by @skiniks
- *(cli)* refactor bun package executor to improve cross-platform compatibility by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.9...rari@0.10.10
## [rari@0.10.9] - 2026-02-26

### 🚀 Features

- *(fetch-cache)* integrate fetch caching into runtime initialization by @skiniks
- *(runtime)* add request context cleanup and optimize fetch caching by @skiniks
- *(runtime)* refactor request context cleanup and optimize fetch caching by @skiniks
- *(fetch,routing)* improve cache key generation and request handling by @skiniks
- *(routing,streaming)* simplify component ID derivation and improve streaming test coverage by @skiniks
- *(fetch,testing)* improve cache key generation and add runtime helpers by @skiniks

### 🐛 Bug Fixes

- *(fetch,streaming)* improve cache handling and clarify test descriptions by @skiniks
- *(routing)* use cow_replace for efficient path normalization by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.8...rari@0.10.9
## [rari@0.10.8] - 2026-02-25

### 🚀 Features

- *(router)* add public router API with navigate function and hooks by @skiniks
- *(router)* add route segment matching and improve parameter extraction by @skiniks
- *(router)* export navigate getter and improve router provider by @skiniks
- *(router)* add navigate deregistration and cleanup on unmount by @skiniks

### 🐛 Bug Fixes

- *(router)* preserve hash in history state and handle hash-based scrolling by @skiniks
- *(router)* improve navigation registration and hash scrolling behavior by @skiniks
- *(router)* refactor parameter extraction and improve navigate registration by @skiniks
- *(router)* add spacing between navigate registration functions by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.10.8 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.7...rari@0.10.8
## [rari@0.10.7] - 2026-02-24

### 🐛 Bug Fixes

- *(rsc)* add fragment element support for RSC rendering by @skiniks
- *(rsc)* improve null handling and empty array detection in streaming by @skiniks
- *(rsc)* use nullish coalescing for children fallback logic by @skiniks
- *(rsc)* improve children null handling in streaming initialization by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.6...rari@0.10.7
## [rari@0.10.6] - 2026-02-24

### 🐛 Bug Fixes

- *(runtime)* improve DOM manipulation safety and performance by @skiniks
- *(runtime)* enhance DOM safety and add HTML sanitization by @skiniks
- *(runtime)* normalize SVG element names to lowercase by @skiniks
- *(runtime)* add error handling for client component hydration by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.5...rari@0.10.6
## [rari@0.10.5] - 2026-02-24

### 🐛 Bug Fixes

- *(AppRouterProvider)* remove redundant cache control headers by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.4...rari@0.10.5
## [rari@0.10.4] - 2026-02-23

### 🚀 Features

- *(http-headers)* add Vary header to all response types by @skiniks
- *(http-headers)* add Vary header to cached responses and fix fragment symbol scope by @skiniks
- *(http-headers)* merge Vary headers from cached responses by @skiniks

### 🐛 Bug Fixes

- *(http-headers)* handle wildcard Vary header early in merge logic by @skiniks

### 🚜 Refactor

- *(server)* simplify nested conditionals by @skiniks
- *(http-headers)* extract Vary header merging logic into utility function by @skiniks
- *(http-headers)* use cached_key for Vary header sorting and merge in 304 responses by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.3...rari@0.10.4
## [rari@0.10.3] - 2026-02-23

### 🐛 Bug Fixes

- *(rendering,router)* correct script type and stabilize navigation ref by @skiniks
- *(router)* use useLayoutEffect for navigate ref synchronization by @skiniks
- *(router)* move ref assignments into useLayoutEffect with cleanup by @skiniks
- *(router)* add null safety to navigateRef and cleanup on unmount by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.2...rari@0.10.3
## [rari@0.10.2] - 2026-02-22

### 🐛 Bug Fixes

- *(router)* ensure stale window and navigate refs update correctly with dependency changes by @skiniks
- *(router)* refactor effect dependencies and improve test reliability by @skiniks
- *(router)* separate event listener registration from stale window effect by @skiniks
- *(rendering)* reorder metadata and asset injection for correct HTML structure by @skiniks
- *(rsc,router,sentry)* sanitize JSON parsing and secure boundary updates by @skiniks
- *(router,sentry)* improve JSON parsing resilience and error handling by @skiniks
- *(router)* improve JSON parsing resilience in route info client by @skiniks
- *(rendering,router,runtime,sentry)* improve security and error handling by @skiniks
- *(rendering,router,runtime,sentry)* enhance security and error handling by @skiniks
- *(rendering,rsc-client,sentry)* enhance security and accessibility by @skiniks
- *(rendering,rsc-client,sentry)* enhance security and sanitization by @skiniks

### 🚜 Refactor

- *(rendering)* consolidate HTML escaping and improve metadata injection by @skiniks
- *(rendering)* consolidate HTML escaping and improve attribute safety by @skiniks
- *(rsc)* replace innerHTML with DOM API in HMR error overlay by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.10.2 by @skiniks
- *(rari)* bump optional dependencies to 0.10.2 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.1...rari@0.10.2
## [rari@0.10.1] - 2026-02-20

### 🚀 Features

- *(caching)* consolidate cache control configuration into server config by @skiniks
- *(rsc)* add promise caching and improve lazy component resolution for HMR by @skiniks
- *(rsc)* implement promise caching and improve lazy component resolution by @skiniks
- *(hmr)* improve error handling and promise cleanup in HMR and RSC runtime by @skiniks
- *(hmr)* improve server URL resolution and add type safety by @skiniks
- *(hmr)* improve error handling and response parsing in HMR runtime by @skiniks
- *(rsc-client-runtime)* improve server URL resolution and add response validation by @skiniks
- *(metadata-injection)* add default charset and viewport meta tags by @skiniks
- *(rsc-layout)* add cache clearing on layout render by @skiniks
- *(rsc-layout)* improve promise caching with unique identifiers by @skiniks

### 🐛 Bug Fixes

- *(server)* validate cache-control header values during config parsing by @skiniks
- *(server)* improve cache-control validation error messages and add type checking by @skiniks
- *(server)* improve path pattern matching and add configurable base path support by @skiniks
- *(rsc)* improve response validation logic in HMR reload handler by @skiniks

### 🎨 Styling

- *(rsc-client-runtime)* improve code formatting and extract server URL resolution by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.10.0...rari@0.10.1
## [rari@0.10.0] - 2026-02-18

### 🚀 Features

- *(og)* add SVG rendering support for open graph images by @skiniks

### 🐛 Bug Fixes

- *(og)* improve SVG rendering precision and component handling by @skiniks
- *(og)* handle async components and rendering errors gracefully by @skiniks
- *(og)* return null for non-function component resolution by @skiniks

### 🚜 Refactor

- *(og)* extract component resolution logic into dedicated method by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.9.3...rari@0.10.0
## [rari@0.9.3] - 2026-02-17

### 🚀 Features

- *(rsc-rendering)* improve RSC shell rendering and payload handling by @skiniks

### 🐛 Bug Fixes

- *(rate_limit)* correct default enabled state in test assertion by @skiniks

### 🚜 Refactor

- extract regex patterns to constants for reusability by @skiniks
- *(node)* remove redundant PATH_SLASHES_REGEX pattern by @skiniks
- optimize regex patterns and simplify conditional logic by @skiniks
- improve regex patterns and fix capture group references by @skiniks
- improve path handling and rename regex constants for clarity by @skiniks
- optimize path resolution and regex pattern ordering by @skiniks
- improve regex patterns and parameter handling by @skiniks
- improve parameter extraction and remove unused path alias by @skiniks
- *(rsc-rendering)* simplify RSC payload handling and element rendering by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.9.3 by @skiniks
- *(rari)* bump optional dependencies to 0.9.3 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.9.2...rari@0.9.3
## [rari@0.9.2] - 2026-02-14

### 🚀 Features

- *(rsc)* fix 404 not-found route handling with streaming support by @skiniks

### 🚜 Refactor

- *(rsc)* simplify not-found rendering and add cache key tests by @skiniks
- *(rsc)* extract streaming setup and add wire format validation by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.9.2 by @skiniks
- *(rari)* bump optional dependencies to 0.9.2 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.9.1...rari@0.9.2
## [rari@0.9.1] - 2026-02-13

### 🚀 Features

- *(rari)* implement fetch caching with request deduplication by @skiniks
- *(rari)* enhance fetch caching with response headers and status text by @skiniks
- *(rari)* refactor fetch caching with header deduplication and content-type detection by @skiniks
- *(rari)* enhance fetch response handling with header extraction and cache key optimization by @skiniks

### 🚜 Refactor

- *(server)* extract client IP detection and make rate limiting environment-aware by @skiniks
- *(server)* implement custom IP extractor and add memory caps to rate limiters by @skiniks
- *(server)* replace HashMap with LRU cache for IP rate limiting by @skiniks
- *(server)* enhance rate limit logging and optimize cleanup by @skiniks
- *(server)* simplify rate limit logger with extracted IP utility by @skiniks
- *(server)* extract HTTP client to dedicated module by @skiniks
- *(runtime)* extract header conversion to dedicated function by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.9.1 by @skiniks
- *(rari)* bump optional dependencies to 0.9.1 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.9.0...rari@0.9.1
## [rari@0.9.0] - 2026-02-12

### 🚀 Features

- *(runtime)* split client components from main bundle by @skiniks
- *(vite)* add import graph tracking for client-only component detection by @skiniks

### 🐛 Bug Fixes

- *(runtime)* improve error handling in file operations and component loading by @skiniks

### 🚜 Refactor

- *(rsc_renderer)* remove render_element_to_html module by @skiniks
- *(runtime)* extract component loading logic and improve client component resolution by @skiniks
- *(runtime)* unify component loading promise handling by @skiniks
- *(runtime)* improve component loading and path normalization by @skiniks

### 🎨 Styling

- format conditional statements and update linting rules by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.14...rari@0.9.0
## [rari@0.8.14] - 2026-02-05

### ⚙️ Miscellaneous Tasks

- *(rari)* add RariResponse to tsdown exports by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.13...rari@0.8.14
## [rari@0.8.13] - 2026-02-05

### 🚜 Refactor

- *(rsc)* migrate HTML sanitization to Rust ops by @skiniks
- *(rsc)* improve HTML rendering and sanitization logic by @skiniks
- *(rsc)* simplify root row selection logic in HTML rendering by @skiniks
- *(rsc)* extract style object serialization into reusable function by @skiniks
- *(rsc)* add unsigned integer handling in JSON rendering by @skiniks
- *(rsc)* improve root row selection logic in HTML rendering by @skiniks
- *(rsc)* expand self-closing HTML tags list for complete coverage by @skiniks
- *(rsc)* migrate route rendering from JavaScript to Rust by @skiniks
- *(rsc)* refactor HTML rendering with row caching and async boxed futures by @skiniks
- *(rsc)* reorder numeric type checks in style serialization by @skiniks
- *(rsc)* improve suspense symbol detection in HTML rendering by @skiniks
- *(rsc)* improve HTML attribute escaping and boolean handling by @skiniks
- *(rsc)* extract self-closing tags constant and improve style serialization by @skiniks
- *(rsc)* add tag name validation in HTML rendering by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.8.12 by @skiniks
- *(rari)* bump optional dependencies to 0.8.12 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.12...rari@0.8.13
## [rari@0.8.12] - 2026-02-04

### 🐛 Bug Fixes

- *(proxy)* improve module path resolution and runtime imports by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.11...rari@0.8.12
## [rari@0.8.11] - 2026-02-04

### 🚀 Features

- *(runtime)* export RSC client runtime modules and migrate to TypeScript by @skiniks
- *(vite)* add wildcard export support and rewrite runtime imports by @skiniks
- *(runtime)* add react-dom types and migrate to virtual RSC client module by @skiniks

### 🐛 Bug Fixes

- improve error handling and request header management by @skiniks
- *(runtime)* improve HTML escaping and RSC element parsing by @skiniks
- *(runtime)* remove unnecessary non-null assertions and improve line splitting by @skiniks
- *(vite)* add trailing comma to import replacement regex by @skiniks
- *(vite)* normalize virtual module imports with file extensions by @skiniks
- *(runtime)* improve error message handling in app rendering by @skiniks
- *(runtime)* improve attribute handling and import path resolution by @skiniks
- *(vite)* simplify import rewriting and improve virtual module resolution by @skiniks
- *(vite)* improve import rewriting with comprehensive pattern matching by @skiniks
- *(vite)* add runtime directory resolution for chunk imports by @skiniks
- *(vite)* improve error handling and add security validation for file resolution by @skiniks
- *(vite)* improve import path matching to support optional parent directory references by @skiniks
- *(vite)* add rari package detection for .mjs file resolution by @skiniks
- *(vite)* improve import path matching for react-server-dom-rari-client by @skiniks
- *(router)* move sitemap directory creation to after module validation by @skiniks
- *(vite)* skip TypeScript declaration files during directory scan by @skiniks

### 🚜 Refactor

- extract logger utilities into shared package by @skiniks
- improve cross-platform compatibility and code clarity by @skiniks
- simplify code and improve test mocking patterns by @skiniks
- improve type safety and path normalization by @skiniks
- *(proxy)* extract path normalization logic and add csrf retry test by @skiniks
- *(runtime)* replace global type declarations with accessor functions by @skiniks
- *(runtime)* extract getClientComponent to shared utility by @skiniks
- *(runtime)* extract global type definitions to shared types module by @skiniks
- *(runtime)* remove unused client component registry and utilities by @skiniks

### ⚙️ Miscellaneous Tasks

- *(runtime)* remove react-server-dom-shim type definitions by @skiniks
- *(package)* remove src directory from published files by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.10...rari@0.8.11
## [rari@0.8.10] - 2026-02-03

### 🚀 Features

- *(rsc-renderer)* improve error handling and RSC serialization format by @skiniks

### 🐛 Bug Fixes

- *(rsc-renderer)* simplify React element type checking logic by @skiniks
- *(vite)* remove redundant component path normalization by @skiniks
- *(rsc-renderer)* improve RSC payload prefix matching logic by @skiniks

### 🚜 Refactor

- *(rsc-renderer)* optimize RSC rendering and improve path handling by @skiniks
- *(rsc-renderer)* simplify style value string conversion logic by @skiniks
- *(rsc-renderer)* improve RSC payload detection and style value handling by @skiniks

### 🧪 Testing

- add comprehensive unit test suite with vitest by @skiniks

### ⚙️ Miscellaneous Tasks

- *(packages)* remove @rari/colors package and migrate to native Node.js utilities by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.9...rari@0.8.10
## [rari@0.8.9] - 2026-02-02

### 🚀 Features

- *(module-loader)* improve package resolution with workspace support by @skiniks
- *(module-loader)* improve workspace package resolution with nested container support by @skiniks

### 🚜 Refactor

- *(module-loader)* simplify workspace root detection logic by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.8...rari@0.8.9
## [rari@0.8.8] - 2026-02-02

### 🐛 Bug Fixes

- *(vite)* handle absolute paths in client and server component resolution by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.7...rari@0.8.8
## [rari@0.8.7] - 2026-02-02

### 🐛 Bug Fixes

- *(module_loader)* improve CommonJS module resolution and require handling by @skiniks
- *(module_loader)* improve CommonJS path resolution and error handling by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.6...rari@0.8.7
## [rari@0.8.6] - 2026-02-02

### 🚀 Features

- *(module_loader)* add CommonJS detection and ESM wrapping support by @skiniks
- *(module_loader)* improve CommonJS detection and require handling by @skiniks

### 🐛 Bug Fixes

- improve error handling and module type detection across build pipeline by @skiniks
- *(vite)* improve export parsing and rolldown output handling by @skiniks
- *(router)* disable code splitting in robots generator build config by @skiniks
- *(vite)* remove unnecessary resolveDir and external config from server build by @skiniks
- *(router)* disable file writing in build configs for generators by @skiniks
- *(module_loader)* improve error handling in CommonJS detection regex by @skiniks
- *(module_loader,router)* improve path resolution and build output handling by @skiniks
- *(router)* ensure output directory exists and improve robots file extension handling by @skiniks
- *(router)* improve type safety and module type handling in robots generator by @skiniks

### 🚜 Refactor

- *(router)* improve variable naming in robots generator by @skiniks

### ⚙️ Miscellaneous Tasks

- migrate remaining uses of esbuild to rolldown by @skiniks
- *(rari)* remove redundant no-op log message by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.5...rari@0.8.6
## [rari@0.8.5] - 2026-02-01

### 🚜 Refactor

- *(rari)* simplify tsdown configuration and external dependencies by @skiniks
- *(packages)* standardize tsconfig includes and improve deploy exports by @skiniks
- *(cache)* move cache directory to .cache and improve initialization by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump version to 0.8.5 by @skiniks
- *(rari)* bump binary package versions to 0.8.5 by @skiniks
- *(rari)* bump version to 0.8.4 by @skiniks
- *(rari)* revert version to 0.8.4 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.4...rari@0.8.5
## [rari@0.8.4] - 2026-01-30

### 🐛 Bug Fixes

- correct typos and improve error handling in RSC rendering by @skiniks
- correct error handling and redirect URL assignment by @skiniks

### 🚜 Refactor

- extract React component and SSR manifest creation logic by @skiniks
- *(rsc)* remove unused rowId parameter from render functions by @skiniks
- *(vite)* extract error messages to variables for clarity by @skiniks
- *(vite)* remove unused component tracking sets by @skiniks

### 🎨 Styling

- add blank lines for improved code readability by @skiniks
- remove unnecessary braces from single-statement conditionals by @skiniks
- simplify conditional expressions and improve code readability by @skiniks
- improve regex patterns for string and path normalization by @skiniks
- *(rsc)* remove redundant loadingComponent check by @skiniks
- *(metadata_collector)* remove unused eslint directive and simplify error handling by @skiniks
- *(rsc)* remove unused isAsyncResult assignment by @skiniks
- remove unused variables and simplify property deletion by @skiniks
- *(render_script)* simplify lazy children detection logic by @skiniks
- remove unused variable assignments and simplify encoding defaults by @skiniks
- *(cli)* remove unnecessary blank lines in detectPackageManager by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.3...rari@0.8.4
## [rari@0.8.3] - 2026-01-30

### 🚀 Features

- *(image-optimizer)* add remote URL validation for security by @skiniks
- *(image-optimizer)* add request timeouts and improve URL validation by @skiniks

### 🐛 Bug Fixes

- *(server)* add URL validation and manual redirect handling by @skiniks
- *(image-optimizer)* redact sensitive URL data in debug logs by @skiniks
- *(image-optimizer)* enhance remote URL validation with private IP detection by @skiniks
- *(image-optimizer)* improve private IP range detection and validation by @skiniks
- *(image-optimizer)* enhance IPv6 private address detection by @skiniks
- *(runtime)* redact RSC operation JSON in error logs by @skiniks

### 🚜 Refactor

- *(runtime)* improve HTTP client error handling with Result type by @skiniks

### ⚡ Performance

- *(image-optimizer)* pre-allocate vector capacity for response bytes by @skiniks
- *(runtime)* implement HTTP client singleton with OnceLock by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.2...rari@0.8.3
## [rari@0.8.2] - 2026-01-30

### 🚀 Features

- *(image)* add quality allowlist configuration for image optimization by @skiniks
- *(image)* add preoptimization manifest support for image variants by @skiniks
- *(image)* add preload image tracking and metadata injection support by @skiniks
- *(image)* improve image scanner and optimizer robustness by @skiniks

### 🐛 Bug Fixes

- *(image)* move preload registration after dry-run check by @skiniks

### 🚜 Refactor

- *(react)* remove polyfill for Object.hasOwn by @skiniks
- *(metadata-injection)* simplify nested conditionals with let-else chains by @skiniks
- *(metadata-injection)* simplify image optimizer reference handling by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.8.2 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.1...rari@0.8.2
## [rari@0.8.1] - 2026-01-29

### 🚀 Features

- *(cli)* add automatic package manager detection and cross-platform execution by @skiniks
- *(cli)* improve package manager detection with monorepo support by @skiniks
- *(vite)* expand optimizeDeps configuration for React core modules by @skiniks
- *(image)* add CLI subcommand for pre-optimizing local images by @skiniks
- *(rari)* export Metadata type and add type annotations to metadata exports by @skiniks
- *(image)* add dry-run mode to image optimization CLI and improve type safety by @skiniks
- *(image)* add rkyv serialization for image cache and improve async file operations by @skiniks

### 🚜 Refactor

- *(rari)* improve path normalization and proxy configuration by @skiniks
- *(rari)* separate server config from manifest and rename types by @skiniks
- improve code quality and type safety across codebase by @skiniks
- improve async handling and optimize image processing pipeline by @skiniks
- modernize code patterns and improve image optimization configuration by @skiniks
- optimize image processing and improve code constants by @skiniks
- improve code clarity and boolean logic in image optimizer and sidebar by @skiniks
- *(image)* optimize cache operations and improve async file handling by @skiniks
- *(image)* make cache get method async and improve file I/O handling by @skiniks
- *(image)* improve dry-run logging format by @skiniks
- *(image)* convert local file read to async operation by @skiniks
- *(image)* improve public directory existence check with async operation by @skiniks
- migrate to ES modules and improve cross-platform compatibility by @skiniks
- *(image)* add path traversal protection for local file access by @skiniks
- *(logger)* extract logging utilities into dedicated module by @skiniks
- *(logger)* remove deprecated logWarning function in favor of logWarn by @skiniks

### 🎨 Styling

- modernize JavaScript and TypeScript code patterns by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.8.1 by @skiniks
- *(rari)* remove unused lazy promise resolution script by @skiniks
- upgrade Node.js minimum version to 20.6.0 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.8.0...rari@0.8.1
## [rari@0.8.0] - 2026-01-27

### 🚀 Features

- *(csp)* add worker-src directive support by @skiniks
- *(vite)* add HTML import detection and build optimization by @skiniks
- *(sitemap)* add dynamic sitemap generation support by @skiniks
- *(sentry)* implement dynamic import and optimize bundle splitting by @skiniks

### 🐛 Bug Fixes

- *(router)* simplify server URL resolution in ClientRouter by @skiniks
- *(rsc)* unwrap React.Fragment layout components correctly by @skiniks

### 🚜 Refactor

- *(colors)* extract colors utility into standalone package by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* update optional dependencies to 0.8.0 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.14...rari@0.8.0
## [rari@0.7.14] - 2026-01-27

### 🐛 Bug Fixes

- *(vite)* correct client reference property names by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.13...rari@0.7.14
## [rari@0.7.13] - 2026-01-27

### 🚀 Features

- *(vite)* improve server build module resolution and client component handling by @skiniks

### 🚜 Refactor

- *(vite)* rename server build plugin for clarity by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.12...rari@0.7.13
## [rari@0.7.12] - 2026-01-27

### 🚀 Features

- *(vite)* enhance client component scanning and import resolution by @skiniks
- *(vite)* enhance server-side component and action reference handling by @skiniks

### 🐛 Bug Fixes

- *(vite)* update component import regex to support alias paths by @skiniks

### 💼 Other

- Add DoS mitigations to server action validation by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.11...rari@0.7.12
## [rari@0.7.11] - 2026-01-26

### 🚀 Features

- *(rari)* add platform entry point to tsdown by @skiniks
- *(rari)* add input options to suppress postcss export warnings by @skiniks

### 🚜 Refactor

- *(router)* replace chokidar with vite dev server watcher by @skiniks
- *(router)* replace dynamic import function with vite-ignore comments by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.10...rari@0.7.11
## [rari@0.7.10] - 2026-01-24

### 💼 Other

- *(tsdown)* enable minification for build output by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.9...rari@0.7.10
## [rari@0.7.9] - 2026-01-24

### 🚜 Refactor

- *(vite)* replace acorn with esbuild by @skiniks
- *(rari)* replace picocolors with internal colors util by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.8...rari@0.7.9
## [rari@0.7.7] - 2026-01-23

### 🚀 Features

- *(rendering)* fix support for dangerouslySetInnerHTML and object-style props by @skiniks
- *(cli)* add dev command and support scoped package names by @skiniks
- *(cli)* add build command and unify package scripts by @skiniks

### 🐛 Bug Fixes

- Suspense boundary support with streaming by @skiniks

### 🚜 Refactor

- *(og-cache)* defer cache directory creation until first use by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.6...rari@0.7.7
## [rari@0.7.6] - 2026-01-21

### 🚀 Features

- *(rari)* refactor routing and rendering architecture with improved component resolution by @skiniks
- *(rari,web)* add custom define option and integrate sponsor link into navigation by @skiniks
- *(og)* add ImageResponse documentation by @skiniks

### 🐛 Bug Fixes

- *(rsc)* update eslint and oxlint rules in page render script by @skiniks

### 🚜 Refactor

- *(exports)* reorganize proxy and image module exports by @skiniks

### 📚 Documentation

- *(rari)* standardize rari branding to lowercase in package description by @skiniks

### 🎨 Styling

- standardize rari branding to lowercase in console messages by @skiniks
- standardize rari branding to lowercase in error messages by @skiniks
- standardize rari branding to lowercase in runtime logs by @skiniks
- standardize rari branding in log messages and error outputs by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.7.5 by @skiniks

### 💼 Other

- standardize rari branding to lowercase by @skiniks
- standardize rari branding to lowercase by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.4...rari@0.7.6
## [rari@0.7.4] - 2026-01-15

### 🚀 Features

- *(rari)* optimize component resolution and rendering performance by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump binary version to 0.7.4 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.3...rari@0.7.4
## [rari@0.7.3] - 2026-01-14

### 🚀 Features

- *(rari)* enhance open graph and twitter metadata handling by @skiniks
- *(rari)* add body scripts extraction and injection support by @skiniks

### 🚜 Refactor

- rename docs directory to web and update references by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump binary version to 0.7.3 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.1...rari@0.7.3
## [rari@0.7.1] - 2026-01-13

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.7.1 by @skiniks
- remove dav1d dependency and update dependencies by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.7.0...rari@0.7.1
## [rari@0.7.0] - 2026-01-13

### 🚀 Features

- *(image)* add image optimization and caching system by @skiniks
- *(og)* add open graph image generation with dynamic rendering by @skiniks
- *(security)* add IP-based rate limiting for critical endpoints by @skiniks
- *(image)* add local image pattern matching and AVIF native support by @skiniks
- *(og)* inject generated OG images into page metadata by @skiniks
- *(security)* add environment-aware rate limiting configuration by @skiniks
- *(image)* change default image format from WebP to AVIF by @skiniks
- *(security)* make CSRF protection optional with environment configuration by @skiniks

### 🐛 Bug Fixes

- *(rsc)* handle stale content and missing promises gracefully by @skiniks

### 🚜 Refactor

- *(error)* simplify error enum and clippy configuration by @skiniks
- *(hmr)* consolidate HMR handlers into unified action endpoint by @skiniks
- *(server)* move register endpoints to development-only routes by @skiniks
- *(rsc)* stream RSC responses directly without buffering by @skiniks
- *(sync)* replace std::sync with parking_lot for better performance by @skiniks
- *(vite)* fix client component HMR handling by @skiniks
- *(image)* rename priority to preload and add custom loader support by @skiniks
- *(api)* consolidate internal routes under /_rari namespace by @skiniks
- *(path)* remove unused custom paths constructor and test by @skiniks
- *(layout)* remove unused skeleton validation and layout structure methods by @skiniks
- *(spam_blocker)* add block reason tracking and improve response handling by @skiniks
- *(server)* improve app router error handling and validation by @skiniks
- *(cache)* remove production environment check from caching logic by @skiniks
- *(rendering)* improve HTML structure handling and asset extraction by @skiniks
- *(config)* migrate CSP and rate limit config from environment variables to manifest by @skiniks
- *(config)* remove TOML file support and simplify configuration loading by @skiniks

### ⚡ Performance

- *(rsc)* replace string allocations with cow-utils for efficiency by @skiniks

### 🎨 Styling

- *(rsc)* remove unnecessary braces from single-statement conditionals by @skiniks
- *(node)* fix formatting in promisify callback handler by @skiniks

### ⚙️ Miscellaneous Tasks

- *(router)* remove item from skip directories list by @skiniks
- *(rari)* bump optional dependencies to 0.7.0 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.6.1...rari@0.7.0
## [rari@0.6.1] - 2026-01-08

### 🚀 Features

- *(server)* implement separate rate limiting for revalidation endpoints by @skiniks
- *(server)* expand spam blocker patterns for WordPress and IDE configs by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.6.0...rari@0.6.1
## [rari@0.6.0] - 2026-01-08

### 🚀 Features

- *(proxy)* add request/response proxy middleware and runtime execution by @skiniks
- *(middleware)* add spam blocker middleware for request filtering by @skiniks
- *(robots)* add robots.txt generation support by @skiniks
- *(metadata)* add comprehensive metadata support for icons, theme, and apple web app by @skiniks
- *(vite)* skip robots and sitemap files in server component scanning by @skiniks

### 🚜 Refactor

- *(router)* remove loading component map generation by @skiniks

### 🎨 Styling

- *(router)* remove unnecessary braces from conditional statements by @skiniks
- *(rari)* remove unnecessary braces from conditional statements by @skiniks
- *(router)* remove unnecessary braces from conditional statements by @skiniks
- remove unnecessary braces from conditional statements by @skiniks
- remove unnecessary braces from conditional statements by @skiniks
- *(vite)* remove unnecessary braces from conditional statements by @skiniks
- *(rari)* remove unnecessary braces from conditional statements by @skiniks
- *(rari)* remove unnecessary braces from conditional statements by @skiniks
- *(router)* remove unnecessary braces from conditional statements by @skiniks
- *(vite)* remove esbuildOptions deprecation warning suppression by @skiniks
- *(rari)* remove unnecessary blank lines from conditional statements by @skiniks
- *(rari)* remove unnecessary blank lines from vite plugin by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* remove useActionState hook and exports by @skiniks
- *(rari)* remove file extensions from mdx exports by @skiniks
- *(rari)* remove AppRouterProvider export from package.json by @skiniks
- *(rari)* remove fsevents from external dependencies by @skiniks
- *(vite)* remove external dependencies configuration by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.30...rari@0.6.0
## [rari@0.5.30] - 2026-01-03

### 🚀 Features

- *(rsc)* add client-side RSC fetching and dev server proxying by @skiniks

### 🚜 Refactor

- *(router)* remove unused exports and internal utilities by @skiniks
- *(router)* remove legacy layout and runtime management systems by @skiniks

### ⚙️ Miscellaneous Tasks

- *(router)* remove router index barrel export and consolidate exports by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.29...rari@0.5.30
## [rari@0.5.29] - 2026-01-02

### 🚀 Features

- *(rsc)* improve streaming updates by @skiniks
- *(rsc)* enhance lazy loading and streaming completion handling by @skiniks
- *(rsc-client-runtime)* improve RSC row parsing by @skiniks
- *(rsc)* optimize lazy loading and promise resolution handling by @skiniks
- *(rari)* implement partial hydration and dynamic module loading by @skiniks
- *(rsc)* implement lazy promise resolution and streaming suspense by @skiniks
- *(rsc)* rename internal module markers from double underscore to tilde prefix by @skiniks
- *(rari)* add chunked transfer encoding to streaming RSC responses by @skiniks
- *(server)* add stream compression support with zstd, brotli, and gzip by @skiniks

### 🐛 Bug Fixes

- *(rsc)* correct row ID generation in serializer by @skiniks
- *(rari)* remove debug console.warn statements from RSC client by @skiniks

### 🚜 Refactor

- *(rsc)* extract HTML closing generation into dedicated method by @skiniks
- *(server)* remove x-accel-buffering header from streaming responses by @skiniks
- *(rsc)* remove suspense module and consolidate functionality by @skiniks

### 🎨 Styling

- *(rari)* remove unnecessary comment by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.28...rari@0.5.29
## [rari@0.5.28] - 2025-12-24

### 🚀 Features

- *(server)* invalidate caches on server action redirects by @skiniks

### 🐛 Bug Fixes

- *(server)* return correct HTTP status codes for not-found routes by @skiniks

### 🚜 Refactor

- *(module-loader)* improve dynamic import path resolution logic by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.27...rari@0.5.28
## [rari@0.5.27] - 2025-12-24

### 🚀 Features

- *(server)* implement on-demand revalidation and response caching by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.26...rari@0.5.27
## [rari@0.5.26] - 2025-12-23

### 🚀 Features

- *(routing)* implement dynamic route info endpoint and remove manifest injection by @skiniks

### 🐛 Bug Fixes

- *(server)* block access to app-routes.json in request handlers by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.25...rari@0.5.26
## [rari@0.5.25] - 2025-12-23

### 🚀 Features

- *(rsc)* add RSC wire format payload and manifest embedding by @skiniks
- *(mdx)* replace mdx-remote with native @mdx-js/mdx compilation by @skiniks

### 🐛 Bug Fixes

- *(rsc)* correct React element symbol and add transitional element support by @skiniks
- *(rsc)* correct React symbol property names from single to double dollar signs by @skiniks
- *(rsc)* update React element symbol to use transitional variant by @skiniks
- *(rsc)* remove ref property from React element objects by @skiniks
- *(rsc)* remove ref property from React element objects by @skiniks
- *(rsc)* update React element symbol to use transitional variant by @skiniks
- *(rsc)* remove ref property and forwardRef from React elements by @skiniks

### 🎨 Styling

- *(rsc)* remove unnecessary braces from single-line conditional by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.24...rari@0.5.25
## [rari@0.5.24] - 2025-12-20

### 🚜 Refactor

- *(rsc)* rename client component registry globals to use tilde prefix by @skiniks
- *(rsc)* migrate global namespace from __rari to ~rari by @skiniks
- *(rsc)* migrate global namespace from __rari to ~rari by @skiniks
- *(rsc)* migrate global namespace from __rsc to ~rsc by @skiniks
- *(rsc)* remove Counter component special handling from RSC traversal by @skiniks
- *(rsc)* migrate global namespace from double underscore to tilde prefix by @skiniks
- *(rsc)* migrate global namespace from double underscore to tilde prefix by @skiniks
- *(rsc)* migrate global namespace from double underscore to tilde prefix by @skiniks
- *(runtime)* migrate error handling globals from double underscore to tilde prefix by @skiniks
- *(rsc)* migrate registry proxy global from double underscore to tilde prefix by @skiniks
- *(hmr)* improve component specifier handling and remove debug logging by @skiniks
- *(rsc)* remove debug logging statements across codebase by @skiniks
- *(runtime)* remove lifecycle logging from LayoutWrapper by @skiniks

### ⚙️ Miscellaneous Tasks

- *(logging)* remove info-level logging statements across codebase by @skiniks
- *(logging)* remove warn-level logging statements by @skiniks
- *(logging)* remove warn-level logging and upgrade to error-level where appropriate by @skiniks
- *(logging)* remove warn-level logging and unused variables by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.23...rari@0.5.24
## [rari@0.5.23] - 2025-12-18

### 🚀 Features

- *(rsc)* implement getData-based page not found detection by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.5.17 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.22...rari@0.5.23
## [rari@0.5.22] - 2025-12-17

### 🐛 Bug Fixes

- *(server)* return 404 status code for not found routes by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.5.16 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.21...rari@0.5.22
## [rari@0.5.21] - 2025-12-17

### 🐛 Bug Fixes

- *(server)* block access to sensitive internal files by @skiniks

### 🚜 Refactor

- *(server)* separate stylesheet and script injection into head and body by @skiniks
- *(rsc)* standardize boundary ID prop naming to ~boundaryId by @skiniks
- *(rsc)* standardize pre-serialized suspense prop naming by @skiniks
- *(rsc)* standardize client component marker prop naming by @skiniks
- *(rsc)* standardize data attribute naming with tilde prefix by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.5.15 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.20...rari@0.5.21
## [rari@0.5.20] - 2025-12-17

### 🚀 Features

- *(runtime)* add module loading and component initialization improvements by @skiniks
- *(rari)* add external module configuration for server builds by @skiniks
- *(server)* improve server action module loading with ESM support by @skiniks

### 🚜 Refactor

- *(vite)* remove unnecessary banners and optimize minification settings by @skiniks
- *(rsc)* remove legacy module fallback patterns and simplify runtime by @skiniks
- *(vite)* simplify node imports transformation in server build by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.19...rari@0.5.20
## [rari@0.5.18] - 2025-12-16

### 🐛 Bug Fixes

- *(server)* correct asset injection detection logic by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.17...rari@0.5.18
## [rari@0.5.17] - 2025-12-16

### 🚀 Features

- *(metadata)* add page metadata collection and injection system by @skiniks

### 🚜 Refactor

- *(server)* extract html wrapping logic into function by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.16...rari@0.5.17
## [rari@0.5.16] - 2025-12-13

### 🚜 Refactor

- *(docs,examples)* migrate to path aliases by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.15...rari@0.5.16
## [rari@0.5.15] - 2025-12-12

### 🚀 Features

- *(rsc)* enhance prop serialization and client component registration by @skiniks
- *(runtime)* enhance Node.js compatibility stubs for fs, path, and process by @skiniks

### 🐛 Bug Fixes

- *(router)* improve component loading fallback logic by @skiniks

### 🚜 Refactor

- *(docs,rari)* improve markdown rendering and module resolution by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.14...rari@0.5.15
## [rari@0.5.13] - 2025-12-11

### 🐛 Bug Fixes

- *(cli)* guard main execution to prevent running when imported as module by @skiniks
- add Win32_System_SystemInformation feature for windows-sys by @skiniks
- *(deps)* expand windows-sys features for Windows API support by @skiniks
- *(deps)* add Win32_System_SystemInformation feature to windows-sys by @skiniks
- *(deps)* add Win32_Networking_WinSock feature to windows-sys by @skiniks

### 🚜 Refactor

- *(runtime)* remove unnecessary clone on cache options by @skiniks

### ⚙️ Miscellaneous Tasks

- *(server)* simplify startup logging and remove verbose debug output by @skiniks
- *(rari)* disable doctests and remove bin tests by @skiniks
- *(server)* remove verbose startup completion messages by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.12...rari@0.5.13
## [rari@0.5.12] - 2025-12-11

### 🚀 Features

- *(router)* improve loading component handling and validation by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.11...rari@0.5.12
## [rari@0.5.11] - 2025-12-11

### 🚀 Features

- *(rari)* improve client-server routing and add manifest middleware by @skiniks
- *(router)* convert loading component modules to Map by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.10...rari@0.5.11
## [rari@0.5.10] - 2025-12-09

### 🚀 Features

- *(server)* add path validation utilities for security by @skiniks
- *(server)* add path validation to HMR component reload handler by @skiniks
- *(server)* add CSRF token protection to server actions by @skiniks
- *(server)* add CSRF token generation and injection to HTML responses by @skiniks
- *(server)* integrate CSRF token generation into RSC rendering pipeline by @skiniks
- *(server)* add configurable CORS support with origin validation by @skiniks
- *(server)* add input validation with configurable depth and size limits by @skiniks
- *(server)* add redirect URL validation with configurable host allowlist by @skiniks
- *(server)* add configurable Content Security Policy support by @skiniks
- *(server)* enhance security headers and simplify CSP configuration by @skiniks
- *(server)* add granular body size limits for API routes by @skiniks
- *(error)* add HTTP status codes and safe error messages for API responses by @skiniks
- *(server)* add configurable rate limiting with per-IP tracking by @skiniks
- *(csrf)* move CSRF token generation to client-side runtime by @skiniks
- *(actions)* add reserved export name validation for server actions by @skiniks
- *(rsc)* add special value and reference type parsing for wire format by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* bump optional dependencies to 0.5.6 by @skiniks
- upgrade dependencies and enhance linting rules by @skiniks
- bump rari version to 0.5.6 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.9...rari@0.5.10
## [rari@0.5.9] - 2025-12-09

### 🚀 Features

- *(rsc)* extract RSC wire format escaping utilities by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.8...rari@0.5.9
## [rari@0.5.8] - 2025-12-04

### 🚀 Features

- *(rsc)* extract client-side RSC runtime from inline and update rendering pipeline by @skiniks
- *(runtime)* extract client-side entry point and RSC wire format parser by @skiniks

### 🚜 Refactor

- *(rsc)* reorganize module structure for rendering pipeline by @skiniks
- *(runtime)* use StreamOpState from ops module by @skiniks
- *(server)* reorganize vite proxy into module structure by @skiniks
- *(server)* reorganize types by @skiniks
- *(server)* reorganize module structure by @skiniks
- *(runtime)* move transpile module into utils by @skiniks
- *(rsc)* extract JavaScript initialization and rendering scripts by @skiniks

### 🎨 Styling

- *(runtime)* clean up linting directives and modernize string formatting by @skiniks

### ⚙️ Miscellaneous Tasks

- *(rari)* configure cargo-machete to ignore num-bigint-dig dependency by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.7...rari@0.5.8
## [rari@0.5.6] - 2025-12-03

### 🐛 Bug Fixes

- *(router)* Add Vite ignore comments to dynamic imports by @skiniks
- *(security)* prevent prototype pollution in server actions (CVE-2025-55182) by @skiniks

### 🚜 Refactor

- *(rsc)* Extract and reorganize type definitions and fix dupes by @skiniks
- *(server)* Reorganize server module structure by @skiniks
- *(runtime)* Extract runtime_factory into submodules by @skiniks
- *(module_loader)* Extract module loader into submodules by @skiniks
- *(runtime)* Extract runtime submodules into new org by @skiniks
- *(rsc)* Reorganize RSC module structure into submodules by @skiniks
- *(rsc)* Extract streaming module scripts into separate files by @skiniks
- *(rsc)* Extract streaming submodules into separate files by @skiniks
- *(rsc)* Extract renderer scripts and constants into separate files by @skiniks
- *(rsc)* Extract renderer core logic and utilities into submodules by @skiniks
- *(rsc)* Extract layout renderer scripts into separate files by @skiniks
- *(layout_renderer)* Extract core logic and utilities into submodules by @skiniks
- *(rsc)* Remove unused fields and dead code by @skiniks
- *(runtime)* Remove unused fields and dead code by @skiniks
- *(rsc,runtime)* Remove auto-register logic and hardcoded paths by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.5...rari@0.5.6
## [rari@0.5.5] - 2025-12-02

### 🚜 Refactor

- *(rsc)* Replace timestamp-based key generation with counter for stable key gen by @skiniks

### ⚙️ Miscellaneous Tasks

- bump binary packages to v0.5.1 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.4...rari@0.5.5
## [rari@0.5.4] - 2025-11-24

### 🚜 Refactor

- *(cli)* fix for issue #45 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.3...rari@0.5.4
## [rari@0.5.1] - 2025-11-24

### 💼 Other

- Merge remote-tracking branch 'origin/main' by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.5.0...rari@0.5.1
## [rari@0.5.0] - 2025-11-24

### 🚀 Features

- *(error)* Add comprehensive streaming and loading state error handling by @skiniks
- *(rsc)* Add RSC wire format parser and streaming layout renderer by @skiniks
- *(rsc)* Refactor streaming render completion to use async/await with channel signaling by @skiniks
- *(router)* Implement client-side routing with layout management and error handling by @skiniks

### 🚜 Refactor

- *(vite)* Simplify client-side rendering logic by @skiniks
- *(exports)* Rename server export to vite for clarity by @skiniks

### 🧪 Testing

- *(layout_renderer)* Remove obsolete assertion messages from tests by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.4.0...rari@0.5.0
## [rari@0.4.0] - 2025-10-30

### 🚀 Features

- *(runtime)* Add API request bridge for Rari server runtime by @skiniks
- *(runtime)* Upgrade Deno dependencies and improve module loading by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.3.3...rari@0.4.0
## [rari@0.3.3] - 2025-10-28

### 🚜 Refactor

- *(rsc)* Remove JSX transformation from core  and simplify dependency extraction by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.3.2...rari@0.3.3
## [rari@0.3.2] - 2025-10-28

### 🐛 Bug Fixes

- prevent false ES module detection when code contains "export" in strings by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.3.1...rari@0.3.2
## [rari@0.3.1] - 2025-10-24

### 🚀 Features

- *(rari)* Add pathname support for layouts and server components by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.3.0...rari@0.3.1
## [rari@0.3.0] - 2025-10-21

### 🚀 Features

- implement app router with dynamic routing, layouts, and error handling; add example application by @skiniks
- add static asset serving and production handling in server by @skiniks
- implement server actions and enhance form handling with progressive enhancement in example app by @skiniks
- *(HMR)* implement component reload functionality and error handling by @skiniks
- *(ssr)* introduce server-side rendering capabilities and configuration options by @skiniks
- *(ssr)* enhance SSR rendering with raw content handling and improved child rendering logic by @skiniks
- *(ssr)* Enhance script and link tag extraction with improved handling by @skiniks
- *(rsc)* Enhance layout rendering with performance metrics and direct HTML rendering by @skiniks
- *(rsc)* introduce direct HTML rendering and enhance layout rendering with caching by @skiniks
- *(runtime)* Enhance request context handling and runtime integration by @skiniks
- *(rsc)* introduce RSC HTML rendering and refactor SSR components by @skiniks
- *(router)* Add support for global and scoped not-found routes by @skiniks

### 🐛 Bug Fixes

- correct component path replacement by @skiniks

### 🚜 Refactor

- remove 'use server' directives from components and update documentation to clarify server/client component usage by @skiniks
- replace entry-client.tsx with virtual import for client components by @skiniks
- simplify server component detection logic by removing redundant checks by @skiniks
- streamline rari router plugin by removing unused options and simplifying route generation logic by @skiniks
- clean up routing code by deleting obsolete files by @skiniks
- remove obsolete '.rari' directory references and streamline routing logic by @skiniks
- unify cache configuration types and simplify route matching logic in server module by @skiniks
- enhance middleware handling and dynamic Vite port config by @skiniks
- enhance async handling in layout and streaming renderers, update RSC traversal logic for better error handling by @skiniks
- remove unused test handler and direct registration route by @skiniks
- expanding HMR for app router support by @skiniks
- *(error)* Improve ModuleReloadError handling with boxed error variant by @skiniks
- *(AppRouterHMRProvider)* streamline event handling and enhance RSC payload management by @skiniks
- *(ssr)* reorganize SSR rendering logic and improve error handling by @skiniks
- *(rsc)* Remove renderer pool and simplify layout rendering by @skiniks
- *(rari)* simplify server component checks and remove unused directory validations by @skiniks
- *(rsc)* Simplify caching logic and remove route-specific cache exclusions by @skiniks
- *(rsc)* Rename RSC function registration global to improve clarity by @skiniks
- *(rsc)* Remove HTML diagnostics and simplify rendering logging by @skiniks
- *(rsc)* enhance HTML template handling and logging by @skiniks
- *(rsc)* consolidate HTML rendering logic and improve cache management by @skiniks
- *(rsc)* Simplify component registration and remove redundant hash-based keys by @skiniks
- *(rsc)* Rename RSC rendering functions to follow consistent naming convention by @skiniks
- *(rsc)* Improve component invalidation and registration mechanisms by @skiniks
- *(rsc)* Improve component import transformation for global component resolution by @skiniks
- *(rsc)* Enhance HTML rendering with raw content support and vendor prefix handling by @skiniks
- *(rsc)* Improve client-side rendering and hydration logic by @skiniks
- *(rsc)* fix hydration logic in renderApp by @skiniks
- *(server)* Enhance static file handling and security configuration by @skiniks
- *(server)* Enhance Content Security Policy configuration by @skiniks
- *(rsc)* Enhance layout renderer test cases with not_found support by @skiniks

### 📚 Documentation

- *(rari)* Add comprehensive package metadata for Cargo.toml by @skiniks

### ⚙️ Miscellaneous Tasks

- update server and Vite configuration ports to 5173 by @skiniks
- *(dependencies)* Update project dependencies to latest versions by @skiniks
- *(dependencies)* Update project dependencies by @skiniks
- fix linting errors by @skiniks
- *(dependencies)* Update project dependencies and linting config by @skiniks
- *(rari)* Bump package version to 0.3.0 by @skiniks
- *(rari)* Bump package version to 0.3.0 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.24...rari@0.3.0
## [rari@0.2.24] - 2025-09-23

### ⚙️ Miscellaneous Tasks

- update dependencies across multiple packages to latest versions by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.23...rari@0.2.24
## [rari@0.2.23] - 2025-09-23

### 🚀 Features

- add support for component initial loading state and enhance HMR functionality by @skiniks

### 🚜 Refactor

- enhance error handling and retry logic in component rendering and registration processes by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.22...rari@0.2.23
## [rari@0.2.22] - 2025-09-04

### 🚜 Refactor

- improve formatting and error handling in extractCacheConfigFromContent function by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.21...rari@0.2.22
## [rari@0.2.21] - 2025-09-04

### ⚙️ Miscellaneous Tasks

- update rari dependencies to version 0.2.15 and remove unused client-dev entry by @skiniks
- update rari to version 0.2.8 and bump dependencies across multiple packages by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.20...rari@0.2.21
## [rari@0.2.20] - 2025-09-04

### 🚜 Refactor

- remove unused router components and functions, simplify package.json dependencies by @skiniks

### ⚙️ Miscellaneous Tasks

- update dependencies across multiple packages to latest versions by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.19...rari@0.2.20
## [rari@0.2.19] - 2025-09-02

### ⚙️ Miscellaneous Tasks

- update rari to version 0.2.7, add caching configuration support, and remove macOS Rust version override in release workflow by @skiniks
- update optionalDependencies for rari to version 0.2.14 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.18...rari@0.2.19
## [rari@0.2.18] - 2025-08-22

### ⚙️ Miscellaneous Tasks

- bump rari version to 0.2.6 and update type annotations by @skiniks
- update dependencies by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.17...rari@0.2.18
## [rari@0.2.17] - 2025-08-21

### ⚙️ Miscellaneous Tasks

- adjust resource limits and improve performance by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.16...rari@0.2.17
## [rari@0.2.16] - 2025-08-21

### ⚙️ Miscellaneous Tasks

- update rari crate version to 0.2.4, adjust dependencies, and improve error handling in module loader by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.15...rari@0.2.16
## [rari@0.2.15] - 2025-08-20

### 🐛 Bug Fixes

- preserve React module side effects to prevent import transformation issues by @skiniks
- rolling back aggressive optimizations by @skiniks

### ⚙️ Miscellaneous Tasks

- update optionalDependencies in package.json to version 0.2.2 for Rari binaries by @skiniks
- bump rari package version to 0.2.3 by @skiniks
- update rari package version to 0.2.4 and format Cargo.toml for consistency by @skiniks
- update rari package version to 0.2.13 and bump optional dependencies to 0.2.9 by @skiniks
- bump rari package version to 0.2.14 by @skiniks
- increase resource limits and configuration parameters for improved performance by @skiniks
- bump rari package version to 0.2.3 by @skiniks
- bump rari package version to 0.2.15-next.0 by @skiniks
- remove CHANGELOG.md and update release script to copy generated changelog to package directory by @skiniks
- update rari package to use workspace link and remove unused cache control settings by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.8...rari@0.2.15
## [rari@0.2.8] - 2025-08-16

### ⚙️ Miscellaneous Tasks

- bump all package versions to 0.2.7 after rollback to stable commit by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.1...rari@0.2.8
## [rari@0.2.2] - 2025-08-15

### 🚀 Features

- enhance documentation and meta description handling by @skiniks
- enhance caching and HTML optimization in Rari server by @skiniks
- enhance Google Tag Manager integration and improve layout responsiveness by @skiniks

### 💼 Other

- Framework-level React DOM optimizations - partial implementation by @skiniks

### 🚜 Refactor

- enhance router functionality and improve code structure by @skiniks
- streamline Vite configuration and enhance component registration by @skiniks

### ⚙️ Miscellaneous Tasks

- update rari package version to 0.2.8 in package.json and dependencies by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.8...rari@0.2.2
## [rari@0.2.1] - 2025-08-13

### 🚜 Refactor

- streamline RscClient endpoint configuration by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.2.0...rari@0.2.1
## [rari@0.2.0] - 2025-08-13

### 🚀 Features

- enhance Vite configuration for React integration by @skiniks

### 🚜 Refactor

- enhance error handling and improve streaming functionality by @skiniks
- streamline error handling and reduce console warnings in init_react.js by @skiniks
- remove streaming_v2 module and update streaming functionality by @skiniks
- simplify fallback handling in rendering components by @skiniks
- streamline module specifier generation and enhance promise resolution handling by @skiniks
- improve promise handling in StreamingRenderer by @skiniks
- update dependency registration logic in RscRenderer by @skiniks
- optimize dependency registration in RscRenderer by @skiniks

### ⚙️ Miscellaneous Tasks

- update rari dependency versions to 0.1.4 in examples and docs, and bump optional dependencies to 0.1.5 in rari package by @skiniks
- update dependencies and improve streaming support by @skiniks
- update rari package version and dependencies by @skiniks
- update oxlint and rolldown-vite dependencies across multiple packages by @skiniks
- update rolldown-vite version to 7.1.2 and enhance streaming functionality by @skiniks
- update changelog generation settings and remove unused changelog files by @skiniks
- update esbuild and eslint-react dependencies by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/rari@0.1.4...rari@0.2.0
## [rari@0.1.4] - 2025-08-07

### ⚙️ Miscellaneous Tasks

- add git-cliff configuration and update changelog generation by @skiniks

