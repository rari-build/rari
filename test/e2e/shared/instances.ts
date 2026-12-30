import type { Socket } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { expect } from '@playwright/test'
import { getBinaryPath } from '../../../packages/rari/src/cli/platform'

export const REDIS_URL = process.env.RARI_TEST_REDIS_URL ?? ''
const FIXTURE = resolve('test/fixtures/app')

export type Cleanup = () => Promise<unknown>
export type OnCleanup = (cleanup: Cleanup) => void

export interface Instance {
  readonly url: string
  readonly recentLog: () => string
  readonly stop: () => Promise<void>
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  server.close()
  await once(server, 'close')
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

export async function createRedisProxy() {
  const target = new URL(REDIS_URL)
  const open = new Set<Socket>()
  let isCut = false
  const server = createServer(client => {
    if (isCut) {
      client.destroy()
      return
    }
    const redis = connect(Number(target.port === '' ? 6379 : target.port), target.hostname)
    for (const [from, to] of [
      [client, redis],
      [redis, client],
    ] as const) {
      open.add(from)
      from.pipe(to)
      from.on('error', () => {})
      from.on('close', () => {
        open.delete(from)
        to.destroy()
      })
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  const url = new URL(REDIS_URL)
  url.host = `127.0.0.1:${address.port}`

  const setCut = (cut: boolean) => {
    isCut = cut
    if (cut) for (const socket of open) socket.destroy()
  }
  return {
    url: url.href,
    setCut,
    close: async () => {
      setCut(true)
      server.close()
      await once(server, 'close')
    },
  }
}

async function linkPackages(from: string, to: string): Promise<void> {
  await mkdir(to)
  for (const name of await readdir(from)) {
    if (name.startsWith('.')) continue
    const source = join(from, name)
    const target = join(to, name)
    if (name.startsWith('@')) await linkPackages(source, target)
    else await symlink(await realpath(source), target, 'junction')
  }
}

export async function createApp(
  serverConfig: Readonly<Record<string, unknown>>,
  onCleanup: OnCleanup,
): Promise<string> {
  const app = await mkdtemp(join(tmpdir(), 'rari-instances-'))
  onCleanup(async () => rm(app, { recursive: true, force: true, maxRetries: 5 }))
  for (const dir of ['dist', 'public', 'src'])
    await cp(join(FIXTURE, dir), join(app, dir), { recursive: true })
  await cp(join(FIXTURE, 'package.json'), join(app, 'package.json'))
  await linkPackages(join(FIXTURE, 'node_modules'), join(app, 'node_modules'))

  const configPath = join(app, 'dist/server/config.json')
  const config: unknown = JSON.parse(await readFile(configPath, 'utf8'))
  await writeFile(configPath, JSON.stringify(Object.assign({}, config, serverConfig)))
  return app
}

export async function startInstance(
  app: string,
  env: Readonly<Record<string, string>>,
  onCleanup: OnCleanup,
): Promise<Instance> {
  const port = await freePort()
  const child = spawn(process.env.RARI_BINARY ?? getBinaryPath(), [], {
    cwd: app,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      RARI_JS_POOL_SIZE: '2',
      ...env,
    },
  })
  let log = ''
  const recentLog = () => log.slice(-4000)
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', chunk => {
      log = `${log}${chunk}`.slice(-8000)
    })
  child.on('error', error => {
    log += error.message
  })
  const stop = async () => {
    const isRunning =
      child.pid !== undefined && child.exitCode === null && child.signalCode === null
    if (!isRunning) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  onCleanup(stop)

  const url = `http://localhost:${port}`
  const readStatus = async () =>
    fetch(`${url}/api/hello`).then(
      response => response.status,
      () => 0,
    )
  try {
    await expect.poll(readStatus, { timeout: 60_000 }).toBe(200)
  } catch (error) {
    await stop()
    throw new Error(`rari did not start:\n${recentLog()}`, { cause: error })
  }
  return { url, recentLog, stop }
}

export async function runCleanups(cleanups: readonly Cleanup[]) {
  const errors: unknown[] = []
  for (const cleanup of cleanups.toReversed())
    await cleanup().catch((error: unknown) => errors.push(error))
  if (errors.length > 0) throw new AggregateError(errors, 'cleanup failed')
}
