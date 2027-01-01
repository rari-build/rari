## [@rari/font@0.19.1] - 2027-01-01

### 🚜 Refactor

- streamline encoding selection and enhance plugin hook filters by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/font@0.19.0...@rari/font@0.19.1
## [@rari/font@0.18.4] - 2026-12-18

### ⚙️ Miscellaneous Tasks

- update rari to 0.18.3 by @skiniks
- update TypeScript and related dependencies to version 7.1.2 by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/font@0.18.2...@rari/font@0.18.4
## [@rari/font@0.18.1] - 2026-12-14

### 🐛 Bug Fixes

- update release notes template and changelog logic for rari tags by @skiniks


**Full Changelog**: https://github.com/rari-build/rari/compare/@rari/font@0.18.0...@rari/font@0.18.1
## [@rari/font@0.18.0] - 2026-12-13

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
