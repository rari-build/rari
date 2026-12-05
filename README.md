<a href="https://rari.build" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/rari-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/rari-light.svg">
    <img alt="rari" src=".github/assets/rari-light.svg" width="200">
  </picture>
</a>

> Runtime Accelerated Rendering Infrastructure

[![npm version](https://npmx.dev/api/registry/badge/version/rari)](https://npmx.dev/package/rari)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Discord](https://img.shields.io/badge/chat-discord-blue?style=flat&logo=discord)](https://discord.gg/GSh2Ak3b8Q)
[![CodSpeed](https://img.shields.io/endpoint?url=https://codspeed.io/badge.json)](https://app.codspeed.io/rari-build/rari?utm_source=badge)

rari is a React Server Components framework that runs on Rust instead of Node. You write regular React: app router, server actions, Suspense and streaming. The HTTP server, RSC renderer and router underneath are Rust with embedded V8, and builds go through Vite.

## Getting started

```bash
npm create rari-app@latest my-app
cd my-app
npm run dev
```

Your app is now running at `http://localhost:5173`. Docs live at [rari.build/docs](https://rari.build/docs).

## Benchmarks

Head-to-head with Next.js (rari v0.17.11, November 20, 2026):

| Metric                             | rari    | Next.js |
| ---------------------------------- | ------- | ------- |
| Requests/sec (50 connections, 30s) | 104,754 | 1,701   |
| Avg latency under load             | 0.48ms  | 29.40ms |
| Single request response time (avg) | 0.10ms  | 1.49ms  |
| Streaming TTFB                     | 1ms     | 12ms    |
| Build time                         | 0.74s   | 2.63s   |
| Bundle size                        | 367 KB  | 578 KB  |

Streaming first content, last byte and throughput come out about even. Full results and methodology are in [rari-build/benchmarks](https://github.com/rari-build/benchmarks), and you can run them yourself.

## Contributing

Bug reports go in [issues](https://github.com/rari-build/rari/issues/new), ideas go in [discussions](https://github.com/rari-build/rari/discussions), and the [contributing guide](.github/CONTRIBUTING.md) covers getting set up locally. Come say hi on [Discord](https://discord.gg/GSh2Ak3b8Q) too.

## Sponsors

Huge thanks to these companies for supporting rari:

<div>
  <a href="https://namespace.so" target="_blank">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/namespace-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/namespace-light.svg">
      <img width="250px" alt="Namespace - High-Performance Cloud Infrastructure" src=".github/assets/namespace-dark.svg">
    </picture>
  </a>
</div>

[Namespace](https://namespace.so) runs our CI on their fast bare-metal runners.

<div>
  <a href="https://get.neon.com/KDQudHN" target="_blank">
    <img width="250px" alt="Neon - Serverless Postgres" src=".github/assets/neon.svg">
  </a>
</div>

[Neon](https://get.neon.com/KDQudHN) makes serverless Postgres with branching and scale to zero.

Want to help keep rari going? [GitHub Sponsors](https://github.com/sponsors/skiniks) is the easiest way, or [reach out](https://github.com/rari-build/rari/discussions).

## License

[MIT](LICENSE)
