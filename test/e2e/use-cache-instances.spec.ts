import type { Socket } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { expect, test } from '@playwright/test'

const REDIS_URL = process.env.RARI_TEST_REDIS_URL ?? ''
const FIXTURE = resolve('test/fixtures/app')
const CLI = resolve('packages/rari/dist/cli.mjs')

interface Instance {
  readonly url: string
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
    close: () => {
      setCut(true)
      server.close()
    },
  }
}

async function createApp(redisUrl: string, buildId: string): Promise<string> {
  const app = await mkdtemp(join(tmpdir(), 'rari-instances-'))
  for (const dir of ['dist', 'public', 'src'])
    await cp(join(FIXTURE, dir), join(app, dir), { recursive: true })
  await cp(join(FIXTURE, 'package.json'), join(app, 'package.json'))
  await symlink(join(FIXTURE, 'node_modules'), join(app, 'node_modules'), 'junction')

  const configPath = join(app, 'dist/server/config.json')
  const config: unknown = JSON.parse(await readFile(configPath, 'utf8'))
  const useCache = {
    remote: { handler: 'redis', url: redisUrl },
    buildId,
  }
  await writeFile(configPath, JSON.stringify(Object.assign({}, config, { useCache })))
  return app
}

async function startInstance(app: string, record: string): Promise<Instance> {
  const port = await freePort()
  const binary = process.env.RARI_BINARY
  const [command, args] =
    binary === undefined ? [process.execPath, [CLI, 'start']] : [binary, [] as string[]]
  const child = spawn(command, args, {
    cwd: app,
    stdio: 'ignore',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      RARI_JS_POOL_SIZE: '2',
      USE_CACHE_INSTANCES_RECORD: record,
    },
  })
  const url = `http://localhost:${port}`
  await expect
    .poll(
      async () =>
        fetch(`${url}/api/hello`).then(
          response => response.status,
          () => 0,
        ),
      { timeout: 60_000 },
    )
    .toBe(200)
  return {
    url,
    stop: async () => {
      const exited = once(child, 'exit')
      if (child.kill('SIGKILL')) await exited
    },
  }
}

test.describe('use cache across two rari processes sharing one Redis', () => {
  test.describe.configure({ mode: 'serial', timeout: 90_000 })
  test.skip(({ isMobile }) => isMobile, 'server behavior does not depend on the browser')
  test.skip(REDIS_URL === '', 'RARI_TEST_REDIS_URL is not set')

  let app: string
  let appBehindProxy: string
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
  const update = async ({ url }: Instance, value: string) => {
    const response = await fetch(`${url}/api/use-cache-instances`, { method: 'POST', body: value })
    expect(response.status).toBe(204)
  }
  const setRecord = async (value: string) => writeFile(record, value)

  test.beforeAll(async () => {
    test.setTimeout(150_000)
    proxy = await createRedisProxy()
    const buildId = `instances-${Date.now()}`
    ;[app, appBehindProxy] = await Promise.all([
      createApp(REDIS_URL, buildId),
      createApp(proxy.url, buildId),
    ])
    record = join(app, 'record.txt')
    await setRecord('initial')
    ;[first, second] = await Promise.all([
      startInstance(app, record),
      startInstance(appBehindProxy, record),
    ])
  })

  test.afterAll(async () => {
    await Promise.all([first.stop(), second.stop()])
    proxy.close()
    for (const dir of [app, appBehindProxy]) await rm(dir, { recursive: true, force: true })
  })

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
    first = await startInstance(app, record)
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
