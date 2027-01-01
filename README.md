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

rari is a React framework. You write React Server Components in TypeScript, and rari runs them on a Rust + V8 runtime instead of Node.

There's no Rust to write or compile. The runtime installs from npm as a prebuilt binary, and your app is regular React: app router, server actions, Suspense and streaming, with builds going through Vite.

## Getting started

```bash
npm create rari-app@latest my-app
cd my-app
npm run dev
```

Your app is now running at `http://localhost:5173`.

## Benchmarks

Head-to-head with Next.js 16.5.3 (rari v0.19.1, January 1, 2027), on a 16-core Linux server:

| Metric                             | rari    | Next.js |
| ---------------------------------- | ------- | ------- |
| Requests/sec (50 connections, 30s) | 177,112 | 1,768   |
| Avg latency under load             | 0.28ms  | 28.29ms |
| Single request response time (avg) | 0.16ms  | 1.54ms  |
| Streaming TTFB                     | 0.45ms  | 2.85ms  |
| Build time                         | 0.93s   | 2.78s   |
| Bundle size                        | 343 KB  | 580 KB  |

Each framework runs as one server process with default settings. rari uses every core, while `next start` runs JavaScript on a single thread, so the gap under load depends on the machine.

Streaming first content, last byte and throughput come out about even. Full results and methodology are in [rari-build/benchmarks](https://github.com/rari-build/benchmarks), and you can run them yourself.

## Sponsors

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

## License

[MIT](LICENSE)
