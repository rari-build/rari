import type { Cleanup, Instance, OnCleanup } from './shared/instances'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  createApp,
  createRedisProxy,
  REDIS_URL,
  runCleanups,
  startInstance,
} from './shared/instances'
import { linkClickHeaders } from './shared/link-click'

async function startCountingSource(onCleanup: OnCleanup): Promise<string> {
  let requests = 0
  const server = createServer((_request, response) => {
    requests += 1
    response.end(`request ${requests}`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  onCleanup(async () => {
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${address.port}/`
}

async function readFetched({ url }: Instance) {
  return (await fetch(`${url}/api/shared-cache`)).text()
}

async function readPage({ url }: Instance, id: string) {
  const response = await fetch(`${url}/shared-cache/${id}`)
  const html = await response.text()
  const page = /record=.*? render=[^;]*/.exec(html)?.[0]
  if (!response.ok || page === undefined)
    throw new Error(`/shared-cache/${id} answered ${response.status} without the page: ${html}`)
  return page
}

async function clickToPage({ url }: Instance, id: string, navigationId: number) {
  const headers = linkClickHeaders({ from: '/', navigationId })
  const response = await fetch(`${url}/shared-cache/${id}`, { headers })
  const body = await response.text()
  const page = /record=.*? render=[^;]*/.exec(body)?.[0]
  if (!response.ok || page === undefined)
    throw new Error(`clicking to /shared-cache/${id} answered ${response.status}: ${body}`)
  expect(body).toContain(`/shared-cache/${id}:`)
  expect(Number(/:(\d+)",/.exec(body)?.[1])).toBe(navigationId)
  return page
}

async function update({ url, recentLog }: Instance, value: string, query = '') {
  const response = await fetch(`${url}/api/shared-cache${query}`, { method: 'POST', body: value })
  expect(response.status, `${await response.text()}\n${recentLog()}`).toBe(204)
}

test.describe('fetch tags in one process', () => {
  test.describe.configure({ timeout: 90_000 })
  test.skip(({ isMobile }) => isMobile, 'server behavior does not depend on the browser')

  test('revalidateTag refreshes a fetch with that tag', async () => {
    const cleanups: Cleanup[] = []
    const onCleanup: OnCleanup = cleanup => {
      cleanups.push(cleanup)
    }
    try {
      const source = await startCountingSource(onCleanup)
      const app = await createApp({ useCache: {} }, onCleanup)
      const env = { SHARED_CACHE_RECORD: join(app, 'record.txt'), SHARED_CACHE_SOURCE: source }
      const server = await startInstance(app, env, onCleanup)

      expect(await readFetched(server)).toBe('request 1')
      expect(await readFetched(server)).toBe('request 1')
      await update(server, 'changed')
      expect(await readFetched(server)).toBe('request 2')
      expect(await readFetched(server)).toBe('request 2')
    } finally {
      await runCleanups(cleanups)
    }
  })
})

interface Backend {
  readonly name: string
  readonly handler: string
  readonly isAvailable: boolean
}

const BACKENDS: readonly Backend[] = [
  { name: 'Redis', handler: 'redis', isAvailable: REDIS_URL !== '' },
  { name: 'custom handler', handler: 'sqlite', isAvailable: true },
]

for (const { name, handler, isAvailable } of BACKENDS)
  test.describe(`cache layers of two rari processes sharing one ${name}`, () => {
    test.describe.configure({ mode: 'serial', timeout: 90_000 })
    test.skip(({ isMobile }) => isMobile, 'server behavior does not depend on the browser')
    test.skip(!isAvailable, 'RARI_TEST_REDIS_URL is not set')

    const cleanups: Cleanup[] = []
    const onCleanup: OnCleanup = cleanup => {
      cleanups.push(cleanup)
    }
    let proxy: Awaited<ReturnType<typeof createRedisProxy>> | undefined
    let record: string
    let remoteRecord: string
    let first: Instance
    let second: Instance

    const run = Date.now()
    const pageId = (name: string) => `${name}-${run}`
    const setRecord = async (value: string) => writeFile(record, value)
    const readSharedPage = async (id: string) => {
      const read = async () => {
        const page = await readPage(first, id)
        return page === (await readPage(second, id)) ? page : ''
      }
      await expect.poll(read, { message: 'both serve one render' }).not.toBe('')
      return read()
    }
    const sharedThrough = (url: string) => {
      const layer = { handler, url, defaultTtlSecs: 3600 }
      return {
        useCache: handler === 'redis' ? {} : { remote: layer, buildId: `shared-cache-${run}` },
        cache: {
          handlers: { sqlite: 'cache-handlers/sqlite.js' },
          layers: { response: layer, layout: layer, fetch: layer },
        },
      }
    }

    test.beforeAll(async () => {
      test.setTimeout(150_000)
      if (handler === 'redis') {
        proxy = await createRedisProxy()
        onCleanup(proxy.close)
      }
      const source = await startCountingSource(onCleanup)
      const app = await createApp(sharedThrough(REDIS_URL), onCleanup)
      const appBehindProxy = await createApp(sharedThrough(proxy?.url ?? REDIS_URL), onCleanup)
      record = join(app, 'record.txt')
      await setRecord('initial')
      remoteRecord = join(app, 'remote-record.txt')
      await writeFile(remoteRecord, 'initial')
      const envFor = (server: string) => ({
        RARI_ORIGIN: 'https://shared-cache.example',
        CACHE_DATABASE: join(app, 'cache.db'),
        USE_CACHE_INSTANCES_RECORD: remoteRecord,
        SHARED_CACHE_RECORD: record,
        SHARED_CACHE_SOURCE: source,
        SHARED_CACHE_SERVER: server,
      })
      ;[first, second] = await Promise.all([
        startInstance(app, envFor('first'), onCleanup),
        startInstance(appBehindProxy, envFor('second'), onCleanup),
      ])
    })

    test.afterAll(async () => runCleanups(cleanups))

    test('one serves the page the other rendered', async () => {
      const page = await readPage(first, pageId('shared'))
      expect(page).toContain('record=initial render=first/')
      await setRecord('changed without revalidating')
      expect(await readPage(second, pageId('shared'))).toBe(page)
    })

    test('a tag revalidated by one reaches the other', async () => {
      const id = pageId('by-tag')
      const cached = await readSharedPage(id)

      await update(second, 'after')

      expect(await readPage(second, id)).toContain('record=after')
      await expect
        .poll(async () => readPage(first, id), { timeout: 5000 })
        .toContain('record=after')
      expect(cached).not.toContain('record=after')
    })

    test('a path revalidated by one reaches the other, and only that path', async () => {
      const [id, otherId] = [pageId('by-path'), pageId('other-path')]
      const cached = await readSharedPage(id)
      const other = await readSharedPage(otherId)

      await update(second, 'unused', `?path=/shared-cache/${id}`)

      expect(await readPage(second, id)).not.toBe(cached)
      await expect.poll(async () => readPage(first, id), { timeout: 5000 }).not.toBe(cached)
      for (const server of [first, second]) expect(await readPage(server, otherId)).toBe(other)
    })

    test('link clicks share one render until its tag or path is revalidated', async () => {
      const id = pageId('clicked')
      const page = await clickToPage(first, id, 1)
      await expect.poll(async () => clickToPage(second, id, 23)).toBe(page)

      await update(second, 'after-click')
      expect(await clickToPage(second, id, 24)).toContain('record=after-click')
      const readFirst = async () => clickToPage(first, id, 2)
      await expect.poll(readFirst, { timeout: 5000 }).toContain('record=after-click')

      const beforePath = await clickToPage(second, id, 25)
      await expect.poll(readFirst).toBe(beforePath)
      await update(second, 'unused', `?path=/shared-cache/${id}`)
      expect(await clickToPage(second, id, 26)).not.toBe(beforePath)
      await expect.poll(readFirst, { timeout: 5000 }).not.toBe(beforePath)
    })

    test('one uses what the other fetched until its tag is revalidated', async () => {
      const fetched = await readFetched(first)
      expect(await readFetched(second)).toBe(fetched)

      await update(second, 'refetch')
      const refetched = await readFetched(first)
      expect(refetched).not.toBe(fetched)
      await expect.poll(async () => readFetched(second)).toBe(await readFetched(first))
    })

    test("both share 'use cache: remote' results until revalidated", async () => {
      test.skip(handler === 'redis', 'covered by use-cache-instances.spec.ts')
      const revalidateWith = async (value: string) => {
        const response = await fetch(`${first.url}/api/use-cache-instances`, {
          method: 'POST',
          body: value,
        })
        expect(response.status).toBe(204)
      }
      const readRemote = async ({ url }: Instance) =>
        (await fetch(`${url}/api/use-cache-instances`)).text()

      await revalidateWith('shared')
      expect(await readRemote(first)).toBe('shared')
      await writeFile(remoteRecord, 'changed without revalidating')
      expect(await readRemote(second)).toBe('shared')
      await revalidateWith('revalidated')
      expect(await readRemote(second)).toBe('revalidated')
    })

    test('without Redis both still answer, and no revalidation is lost', async () => {
      test.skip(proxy === undefined, 'only Redis can be cut off')
      await update(second, 'before-outage')
      await expect
        .poll(async () => readPage(first, pageId('outage')))
        .toContain('record=before-outage')
      await expect
        .poll(async () => readPage(second, pageId('outage')))
        .toContain('record=before-outage')

      proxy?.setCut(true)
      await update(second, 'during-outage')
      expect(await readPage(second, pageId('outage'))).toContain('record=during-outage')
      expect(await readPage(second, pageId('never-rendered'))).toContain('record=during-outage')

      proxy?.setCut(false)
      await expect
        .poll(async () => readPage(first, pageId('outage')), { timeout: 10_000 })
        .toContain('record=during-outage')
    })
  })
