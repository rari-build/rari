## [@rari/use-cache@0.19.1] - 2027-01-01

### 🚀 Features

- add benchmarks for request handling and module parsing by @skiniks

### 🐛 Bug Fixes

- update optional dependencies to version 0.19.1


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.19.0...@rari/use-cache@0.19.1
## [@rari/use-cache@0.19.0] - 2026-12-30

## Highlights

- **Fix: one visitor's data could be shown to another.** Upgrade `@rari/use-cache` and `rari` together. In 0.15.0 to 0.18.4 it could happen when:
  - a `'use cache'` or `'use cache: remote'` function read `cookies()` or `headers()`. The first visitor's result was stored and served to everyone.
  - a `'use cache: private'` function read `headers()`. Visitors who sent no cookies shared one result.
  - a cached function received a class instance or JSX. Different values could count as the same argument, so a call could return the result of an earlier one.
- **Fix: old data could come back after a revalidation.** A function that read its data just before `revalidateTag`, but finished after it, could store the old value and keep serving it. Those results are now thrown away.
- **Works in more places:** arrow functions, methods and functions inside other functions can now be cached, and the outer variables they use are part of the cache key. When a call can't be cached, the server logs a warning that says why.
- **Old values are refreshed in the background:** after `revalidate` passes, the next call gets the old value right away while rari computes a new one. After `expire`, callers wait for a new value.
- **Bring your own store:** `'use cache: remote'` can use a handler you write, as well as Redis and redb. See [Custom cache handlers](https://rari.build/docs/getting-started/deploying#custom-cache-handlers).
- **redb works with several rendering workers:** before, only the first worker could open the file.

The new [Caching guide](https://rari.build/docs/getting-started/caching) covers the directives, lifetimes and tags. The functions that control caching can now be imported from `rari/cache`.

## Breaking Changes

- **`cookies()` and `headers()` throw inside shared caches:** this applies to `'use cache'` and `'use cache: remote'`. Read them outside and pass in only the value you need, or use `'use cache: private'`.
- **Private results last for one request:** `'use cache: private'` no longer keeps anything on the server between requests, so the function runs again on each one. To reuse work between requests, move the part that isn't personal into a `'use cache'` function.
- **Directives that were ignored now count:** `'use cache'` on a nested function, arrow function or method used to do nothing, and now caches it. The build now fails if the function isn't `async` or uses `this`, or if the kind is misspelled, such as `'use cache: remtoe'`.
- **Old values can be served after `revalidate`:** a result used to be recomputed before it was returned, after 15 minutes by default. Now calls get the old value, however old it is, until a refresh in the background succeeds. To set a limit, use `expire`, for example `cacheLife({ revalidate: 60, expire: 3600 })`.

### 🚀 Features

- implement request data isolation for private and shared caches by @skiniks
- enhance cache key handling and session management in use-cache by @skiniks
- enhance caching functionality with nested function support by @skiniks
- implement render cache and enhance caching functionality for nested functions by @skiniks
- enhance render caching and metadata handling by @skiniks
- complete 'use cache: private' and 'use cache: remote' by @skiniks
- share caches between servers through Redis or a custom handler by @skiniks

### 🐛 Bug Fixes

- stop serving stale cache entries after a revalidation by @skiniks
- address review findings on request isolation and cache lifetimes by @skiniks
- run cached functions with the values from their call by @skiniks
- follow reassigned helpers and keep router state current by @skiniks
- enhance outer_symbols and add tests for function variable isolation by @skiniks
- update dependencies for improved stability and performance by @skiniks
- update optional dependencies to version 0.19.0


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.18.4...@rari/use-cache@0.19.0
## [@rari/use-cache@0.18.4] - 2026-12-17

### 🐛 Bug Fixes

- update optional dependencies to version 0.18.4

### ⚙️ Miscellaneous Tasks

- update TypeScript and related dependencies to version 7.1.2 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.18.2...@rari/use-cache@0.18.4
## [@rari/use-cache@0.18.2] - 2026-12-16

### ⚙️ Miscellaneous Tasks

- update optional dependencies to version 0.18.2


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.18.1...@rari/use-cache@0.18.2
## [@rari/use-cache@0.18.1] - 2026-12-14

### ⚙️ Miscellaneous Tasks

- update optional dependencies to version 0.18.1


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.18.0...@rari/use-cache@0.18.1
## [@rari/use-cache@0.18.0] - 2026-12-14

### 🚀 Features

- [**breaking**] use every CPU core by default; fix cross-visitor page cache leak by @skiniks
- implement revalidation mechanism for server actions and cache management by @skiniks
- *(cli)* [**breaking**] make the rari binary self-sufficient so `rari start` execs it (#439) by @skiniks

### 🐛 Bug Fixes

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
- *(use-cache)* give each computation its own write token by @skiniks
- *(use-cache)* drop writes whose token is out of date by @skiniks
- *(release)* keep changelogs complete and scoped to each package by @skiniks
- clean up styling after rule removal/change (#440) by @skiniks
- update @rari/font dependency version and catalog references by @skiniks

### 🧪 Testing

- *(fixtures)* write todo sessions atomically by @skiniks

### ⚙️ Miscellaneous Tasks

- update dependencies and configurations by @skiniks
- bump crates by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.11...@rari/use-cache@0.18.0
## [@rari/use-cache@0.17.11] - 2026-11-20

### 🚀 Features

- enhance import handling and diagnostics by @skiniks
- enhance CJS and ESM analysis, improve diagnostics, and update Cargo.toml dependencies by @skiniks
- improve CJS analysis caching logic by @skiniks
- enhance JSX pragma handling and improve argument naming in cache declaration functions by @skiniks
- update async function syntax to use rest parameters for improved argument handling by @skiniks

### ⚙️ Miscellaneous Tasks

- update dependencies by @skiniks
- update optional dependencies to version 0.17.11


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.10...@rari/use-cache@0.17.11
## [@rari/use-cache@0.17.10] - 2026-11-16

### 💼 Other

- update crates by @skiniks
- bump use-cache version by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.9...@rari/use-cache@0.17.10
## [@rari/use-cache@0.17.8] - 2026-10-22

### ⚙️ Miscellaneous Tasks

- upgrade project crates by @skiniks
- update optional dependencies to version 0.17.8


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.7...@rari/use-cache@0.17.8
## [@rari/use-cache@0.17.7] - 2026-10-17

### ⚙️ Miscellaneous Tasks

- update @rari/use-cache dependencies to version 0.17.7 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.6...@rari/use-cache@0.17.7
## [@rari/use-cache@0.17.6] - 2026-10-16

### ⚙️ Miscellaneous Tasks

- update @rari/use-cache dependencies to version 0.17.6 across all platforms


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.5...@rari/use-cache@0.17.6
## [@rari/use-cache@0.17.4] - 2026-10-10

### ⚙️ Miscellaneous Tasks

- *(use-cache)* update optional dependencies to version 0.17.4


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.3...@rari/use-cache@0.17.4
## [@rari/use-cache@0.17.3] - 2026-10-08

### ⚙️ Miscellaneous Tasks

- update dependencies in Cargo.toml by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.1...@rari/use-cache@0.17.3
## [@rari/use-cache@0.17.1] - 2026-09-29

### 🐛 Bug Fixes

- strip RSC directives and harden Context, use-cache, and soft-nav merge by @skiniks

### ⚙️ Miscellaneous Tasks

- update optional dependencies for @rari/use-cache to version 0.17.1


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.17.0...@rari/use-cache@0.17.1
## [@rari/use-cache@0.17.0] - 2026-09-28

### 🚀 Features

- add to linting configuration and update pnpm workspace by @skiniks

### 🚜 Refactor

- update linting configurations and sorting rules for JSON files by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.16.0...@rari/use-cache@0.17.0
## [@rari/use-cache@0.16.0] - 2026-09-23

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

### ⚙️ Miscellaneous Tasks

- update dependencies across multiple packages including async-compression, clap, and pnpm to latest versions for improved stability and features by @skiniks
- update Node.js version requirements across documentation and configuration files to >=24.21.0 by @skiniks
- update dependencies by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.17...@rari/use-cache@0.16.0
## [@rari/use-cache@0.15.16] - 2026-08-31

### 🚜 Refactor

- clean up oxlint comments across multiple files for consistency and clarity by @skiniks
- improve oxlint comments for clarity and consistency by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.14...@rari/use-cache@0.15.16
## [@rari/use-cache@0.15.14] - 2026-08-24

## Highlights

- **Optional Oxc React Compiler:** set `rari({ compiler: true })` (or pass compiler options) to run experimental native React Compiler on the client via `oxc-transform-react`. React 19 only (`react/compiler-runtime`). Install the optional peer: `pnpm add -D oxc-transform-react`.
- **Cache budgets and keys:** fetch/module caches honor a shared `cache.maxBytes` budget with correct eviction accounting; HTML cache TTL follows `Cache-Control` `max-age` / `s-maxage`; tracking query params are stripped from HTML cache keys (and render `searchParams`).
- **redb `'use cache'` remote storage:** expired gets no longer panic on open page refs, and a concurrent refresh cannot be deleted by a stale expiration cleanup.

## Breaking Changes

- None.

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update various package versions in Cargo.lock and Cargo.toml files by @skiniks
- *(dependencies)* update @rari/use-cache packages to version 0.15.14 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.13...@rari/use-cache@0.15.14
## [@rari/use-cache@0.15.13] - 2026-08-15

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update optional dependencies to version 0.15.13 across all platforms by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.12...@rari/use-cache@0.15.13
## [@rari/use-cache@0.15.12] - 2026-08-13

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update async-trait to 0.1.92, thiserror to 2.0.20, and various other package versions by @skiniks
- *(dependencies)* update optional dependencies to version 0.15.12 for all platforms by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.11...@rari/use-cache@0.15.12
## [@rari/use-cache@0.15.11] - 2026-08-12

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update @rari/use-cache packages to version 0.15.11 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.10...@rari/use-cache@0.15.11
## [@rari/use-cache@0.15.10] - 2026-08-11

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update rari packages to version 0.15.10 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.9...@rari/use-cache@0.15.10
## [@rari/use-cache@0.15.9] - 2026-08-08

### 🧪 Testing

- *(rust)* standardize unit tests under mod tests by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update @rari/use-cache packages to version 0.15.9 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.8...@rari/use-cache@0.15.9
## [@rari/use-cache@0.15.8] - 2026-08-05

## Highlights

- **More reliable Vite RSC transforms:** client-import rewrites no longer depend on fragile regex. Both the Vite plugin and server component builder use lexer/import spans, so multi-line, aliased, combined, and namespace `'use client'` imports are rewritten correctly instead of silently bundling client code into the server graph.
- **Inline `'use server'` actions:** registration covers export-default and arrow forms, preserves type-only imports, and collects export names accurately (including `export * as` / multi-export client stubs) so actions register once and stay wired through Flight.
- **Faster HMR for server components:** re-registration is scoped to the changed component and its transitive importers instead of rebundling the full graph on every edit. Shared exponential-backoff health checks replace fixed-interval polling.
- **Flight client patch safety:** React browser Flight vendor patches fail loudly on anchor drift (no silent no-ops after React bumps). Vendor bundles stamp exact package versions plus a `versions.json` manifest; CI runs the React ESM bundling step so patch and version agreement stay enforced.

## Breaking Changes

- None.

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update various package versions by @skiniks
- *(dependencies)* update @rari/use-cache packages to version 0.15.8 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.7...@rari/use-cache@0.15.8
## [@rari/use-cache@0.15.7] - 2026-07-29

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update various packages including async-compression, http, napi, and eslint-related packages by @skiniks
- *(dependencies)* update @rari/use-cache packages to version 0.15.7 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.6...@rari/use-cache@0.15.7
## [@rari/use-cache@0.15.6] - 2026-07-26

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update @rari/use-cache packages to version 0.15.6 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.5...@rari/use-cache@0.15.6
## [@rari/use-cache@0.15.5] - 2026-07-23

### 🚀 Features

- wire JS pool into streaming and cut Suspense stream latency by @skiniks

### ⚙️ Miscellaneous Tasks

- *(dependencies)* update various package versions by @skiniks
- *(use-cache)* update optional dependencies to version 0.15.5 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.4...@rari/use-cache@0.15.5
## [@rari/use-cache@0.15.3] - 2026-07-15

### ⚙️ Miscellaneous Tasks

- update optional dependencies to version 0.15.3 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.2...@rari/use-cache@0.15.3
## [@rari/use-cache@0.15.2] - 2026-07-14

### 🚜 Refactor

- introduce TransformError enum for improved error handling in transform module by @skiniks

### ⚙️ Miscellaneous Tasks

- update optional dependencies to version 0.15.2 for all platforms in package.json and pnpm-lock.yaml by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.1...@rari/use-cache@0.15.2
## [@rari/use-cache@0.15.1] - 2026-07-13

### ⚙️ Miscellaneous Tasks

- *(dependencies)* upgrade @rari/use-cache packages to version 0.15.1 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/use-cache@0.15.0...@rari/use-cache@0.15.1
## [@rari/use-cache@0.15.0] - 2026-07-13

### 🚀 Features

- use cache remote (Redis) + native addon by @jarick
- add redb backend for use cache remote storage by @skiniks
- add cache storage modules for use-cache by @skiniks
- *(use-cache)* extend runtime parity, revalidation, and headers support by @skiniks
- migrate from @typescript/native-preview to TypeScript 7 🎉 by @skiniks

### 🐛 Bug Fixes

- *(use-cache)* gracefully handle unsupported platforms and improve error handling by @skiniks
- *(use-cache)* address review findings and consolidate RariGlobal access by @skiniks

### 🚜 Refactor

- *(cache-wrapper)* move cache-wrapper export to use-cache package by @skiniks
- *(use-cache)* extract deterministic-stringify into separate export by @skiniks
- *(use-cache)* remove internal runtime exports from public API by @skiniks
- simplify redis integration and update dependencies by @skiniks
- streamline rendering and module loading by introducing rsc-references by @skiniks
- rename rari dependencies and update CI workflows by @skiniks
- remove unused cache storage modules and update imports by @skiniks
- streamline cache storage retrieval and enhance mock backend functionality by @skiniks
- update import paths to use aliasing by @skiniks
- *(use-cache)* streamline error handling and logging in transform function by @skiniks
- *(use-cache)* remove quick-lru dependency and implement custom LRU cache by @skiniks

### ⚙️ Miscellaneous Tasks

- *(use-cache)* rename crate and package from use-cache-transform by @skiniks
- update GitHub Actions versions and integrate use-cache package builds by @skiniks
- update dependencies and configuration for use-cache distribution by @skiniks
- standardize product naming in descriptions and documentation by @skiniks
- update dependencies in Cargo.toml files across the project by @skiniks
- simplify build scripts by removing redundant clean command by @skiniks
- update dependencies in Cargo.toml files to use workspace references and ensure consistent versioning across Deno ecosystem by @skiniks
- update dependencies in Cargo.toml files to use workspace references for improved consistency and alignment with Deno ecosystem by @skiniks
- update justfile and Cargo.toml for consistency, add prepare_binaries tool for building platform-specific binaries and addons by @skiniks
- add CodSpeed benchmarks for use-cache transformer by @skiniks
- *(dependencies)* update various package versions by @skiniks
- *(dependencies)* update optional dependencies to use workspace references by @skiniks
- *(dependencies)* update optional dependencies to version 0.15.0 and adjust pnpm workspace configuration by @skiniks


