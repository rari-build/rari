// oxlint-disable typescript/prefer-readonly-parameter-types

import { core } from 'ext:core/mod.js'

const { initializeDebugEnv } = core.loadExtScript<
  typeof import('ext:deno_node/internal/util/debuglog.ts')
>('ext:deno_node/internal/util/debuglog.ts')

initializeDebugEnv('rari')

function getPlatform(): string {
  try {
    const os = g.Deno.build.os

    if (os === 'darwin') return 'darwin'
    if (os === 'linux') return 'linux'

    return 'win32'
  } catch {
    return 'linux'
  }
}

function getArch(): string {
  try {
    const arch = g.Deno.build.arch

    if (arch === 'x86_64') return 'x64'

    return 'arm64'
  } catch {
    return 'x64'
  }
}

function createProcessShim() {
  return {
    env: {},
    cwd: () => {
      try {
        return g.Deno.cwd() || '/'
      } catch {
        return '/'
      }
    },
    nextTick: (fn: () => void) => {
      queueMicrotask(fn)
    },
    platform: getPlatform(),
    arch: getArch(),
    version: 'v__NODE_VERSION__',
    versions: {
      node: '__NODE_VERSION__',
      v8: '__V8_VERSION__',
    },
    argv: ['node'],
    execPath: (() => {
      try {
        return g.Deno.execPath() || '/usr/bin/node'
      } catch {
        return '/usr/bin/node'
      }
    })(),
    execArgv: [],
    pid: (() => {
      try {
        return g.Deno.pid
      } catch {
        return 1
      }
    })(),
    ppid: (() => {
      try {
        return g.Deno.ppid
      } catch {
        return 0
      }
    })(),
    title: 'node',
    exit: (code: string | number | null = 0) => {
      if (typeof g.Deno.exit === 'function') {
        const exitCode = typeof code === 'number' ? code : 0
        g.Deno.exit(exitCode)
      }
    },
    kill: () => {},
    memoryUsage: () => ({
      rss: 0,
      heapTotal: 0,
      heapUsed: 0,
      external: 0,
      arrayBuffers: 0,
    }),
    uptime: () => 0,
    hrtime: () => [0, 0] as [number, number],
    binding: () => ({}),
    stdout: {
      write: (data: string) => {
        console.warn(data)
      },
      isTTY: false,
    },
    stderr: {
      write: (data: string) => {
        console.error(data)
      },
      isTTY: false,
    },
    stdin: {
      isTTY: false,
    },
  }
}

function patchProcessShim(process: { [key: string]: unknown }) {
  if (typeof process.platform !== 'string' || !process.platform) process.platform = getPlatform()

  if (typeof process.arch !== 'string' || !process.arch) process.arch = getArch()

  if (process.env == null || typeof process.env !== 'object') process.env = {}

  if (typeof process.cwd !== 'function') {
    process.cwd = () => {
      try {
        return g.Deno.cwd() || '/'
      } catch {
        return '/'
      }
    }
  }

  if (typeof process.nextTick !== 'function') {
    process.nextTick = (fn: () => void) => {
      queueMicrotask(fn)
    }
  }
}

const PROCESS_EVENT_METHODS = [
  'on',
  'once',
  'off',
  'addListener',
  'prependListener',
  'prependOnceListener',
  'removeListener',
  'removeAllListeners',
  'emit',
  'listeners',
  'listenerCount',
  'setUncaughtExceptionCaptureCallback',
  'hasUncaughtExceptionCaptureCallback',
] as const

const loadNodeProcess = core.createLazyLoader<{ default: Record<string, unknown> }>('node:process')

function delegateProcessEvents(process: { [key: string]: unknown }) {
  for (const method of PROCESS_EVENT_METHODS) {
    if (typeof process[method] === 'function') continue
    process[method] = (...args: unknown[]) => {
      const nodeProcess = loadNodeProcess().default
      const fn = nodeProcess[method]
      if (typeof fn !== 'function') return undefined
      // oxlint-disable-next-line typescript/no-unsafe-return
      return Reflect.apply(fn, nodeProcess, args)
    }
  }
}

if (!g.process) {
  g.process = createProcessShim()
} else {
  patchProcessShim(g.process)
}
delegateProcessEvents(g.process)

const loadNodeBuffer = core.createLazyLoader<{ Buffer: unknown }>('node:buffer')

if (!Object.hasOwn(g, 'Buffer')) {
  Object.defineProperty(g, 'Buffer', {
    get() {
      const { Buffer } = loadNodeBuffer()
      Object.defineProperty(g, 'Buffer', { value: Buffer, writable: true, configurable: true })
      return Buffer
    },
    set(value: unknown) {
      Object.defineProperty(g, 'Buffer', { value, writable: true, configurable: true })
    },
    configurable: true,
  })
}

g.global ??= globalThis

if (!g.require) {
  const requireFn = function (specifier: string): never {
    throw new Error(
      `require('${specifier}') is not supported. Use ES modules: import ${specifier.replace(/^node:/, '')} from '${specifier}'`,
    )
  }
  requireFn.resolve = function (specifier: string) {
    return specifier
  }
  g.require = requireFn
}
