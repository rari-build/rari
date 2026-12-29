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
import { expect, test } from '@playwright/test'
import { getBinaryPath } from '../../packages/rari/src/cli/platform'

const REDIS_URL = process.env.RARI_TEST_REDIS_URL ?? ''
const FIXTURE = resolve('test/fixtures/app')

type Cleanup = () => Promise<unknown>
type OnCleanup = (cleanup: Cleanup) => void

interface Instance {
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

async function createRedisProxy() {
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

async function createApp(redisUrl: string, buildId: string, onCleanup: OnCleanup): Promise<string> {
  const app = await mkdtemp(join(tmpdir(), 'rari-instances-'))
  onCleanup(async () => rm(app, { recursive: true, force: true, maxRetries: 5 }))
  for (const dir of ['dist', 'public', 'src'])
    await cp(join(FIXTURE, dir), join(app, dir), { recursive: true })
  await cp(join(FIXTURE, 'package.json'), join(app, 'package.json'))
  await linkPackages(join(FIXTURE, 'node_modules'), join(app, 'node_modules'))

  const configPath = join(app, 'dist/server/config.json')
  const config: unknown = JSON.parse(await readFile(configPath, 'utf8'))
  const useCache = {
    remote: { handler: 'redis', url: redisUrl },
    buildId,
  }
  await writeFile(configPath, JSON.stringify(Object.assign({}, config, { useCache })))
  return app
}

async function startInstance(app: string, record: string, onCleanup: OnCleanup): Promise<Instance> {
  const port = await freePort()
  const child = spawn(process.env.RARI_BINARY ?? getBinaryPath(), [], {
    cwd: app,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      RARI_JS_POOL_SIZE: '2',
      USE_CACHE_INSTANCES_RECORD: record,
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

async function runCleanups(cleanups: readonly Cleanup[]) {
  const errors: unknown[] = []
  for (const cleanup of cleanups.toReversed())
    await cleanup().catch((error: unknown) => errors.push(error))
  if (errors.length > 0) throw new AggregateError(errors, 'cleanup failed')
}

test.describe('use cache across two rari processes sharing one Redis', () => {
  test.describe.configure({ mode: 'serial', timeout: 90_000 })
  test.skip(({ isMobile }) => isMobile, 'server behavior does not depend on the browser')
  test.skip(REDIS_URL === '', 'RARI_TEST_REDIS_URL is not set')

  const cleanups: Cleanup[] = []
  const onCleanup: OnCleanup = cleanup => {
    cleanups.push(cleanup)
  }
  let app: string
  let record: string
  let proxy: Awaited<ReturnType<typeof createRedisProxy>>
  let first: Instance
  let second: Instance

  const readRemote = async ({ url }: Instance) => {
    const response = await fetch(`${url}/api/use-cache-instances`)
    return response.text()
  }
  const readPage = async ({ url }: Instance) => {
    const html = await (await fetch(`${url}/use-cache-instances`)).text()
    return /remote=\S+ in-memory=[\w-]+/.exec(html)?.[0]
  }
  const update = async ({ url, recentLog }: Instance, value: string) => {
    const response = await fetch(`${url}/api/use-cache-instances`, { method: 'POST', body: value })
    expect(response.status, `${await response.text()}\n${recentLog()}`).toBe(204)
  }
  const setRecord = async (value: string) => writeFile(record, value)

  test.beforeAll(async () => {
    test.setTimeout(150_000)
    proxy = await createRedisProxy()
    onCleanup(proxy.close)
    const buildId = `instances-${Date.now()}`
    app = await createApp(REDIS_URL, buildId, onCleanup)
    const appBehindProxy = await createApp(proxy.url, buildId, onCleanup)
    record = join(app, 'record.txt')
    await setRecord('initial')
    ;[first, second] = await Promise.all([
      startInstance(app, record, onCleanup),
      startInstance(appBehindProxy, record, onCleanup),
    ])
  })

  test.afterAll(async () => runCleanups(cleanups))

  test('both serve one shared value until it is revalidated', async () => {
    await update(first, 'shared')
    expect(await readRemote(first)).toBe('shared')
    await setRecord('changed without revalidating')
    expect(await readRemote(second)).toBe('shared')

    await update(first, 'revalidated')
    expect(await readRemote(second)).toBe('revalidated')
  })

  for (const direction of ['first', 'second'] as const) {
    test(`a tag revalidated by the ${direction} process reaches the other`, async () => {
      const [writer, reader] = direction === 'first' ? [first, second] : [second, first]
      const before = `${direction}-before`
      const after = `${direction}-after`

      await update(writer, before)
      const oldPage = `remote=${before} in-memory=${before}`
      for (const instance of [writer, reader]) {
        expect(await readRemote(instance)).toBe(before)
        expect(await readPage(instance)).toBe(oldPage)
      }
      await setRecord('changed without revalidating')
      expect(await readPage(reader)).toBe(oldPage)

      await update(writer, after)

      const newPage = `remote=${after} in-memory=${after}`
      expect(await readPage(writer)).toBe(newPage)
      await expect.poll(async () => readPage(reader), { timeout: 5000 }).toBe(newPage)
    })
  }

  test('a restarted process still sees later revalidations of older entries', async () => {
    await update(second, 'before-restart')
    expect(await readRemote(first)).toBe('before-restart')
    await first.stop()
    first = await startInstance(app, record, onCleanup)
    await setRecord('changed without revalidating')
    expect(await readRemote(second)).toBe('before-restart')

    await update(first, 'after-restart')
    expect(await readRemote(second)).toBe('after-restart')
  })
  test('a tag revalidated while one process cannot reach Redis is not lost', async () => {
    await update(second, 'before-outage')
    for (const instance of [first, second]) expect(await readRemote(instance)).toBe('before-outage')

    proxy.setCut(true)
    await update(second, 'during-outage')
    expect(await readRemote(second)).toBe('during-outage')
    expect(await readRemote(first)).toBe('before-outage')

    proxy.setCut(false)
    await expect.poll(async () => readRemote(first), { timeout: 10_000 }).toBe('during-outage')
    expect(await readRemote(second)).toBe('during-outage')
  })
})
