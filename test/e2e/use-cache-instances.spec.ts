import type { Cleanup, Instance, OnCleanup } from './shared/instances'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  createApp,
  createRedisProxy,
  REDIS_URL,
  runCleanups,
  startInstance,
} from './shared/instances'

function sharedThrough(url: string, buildId: string) {
  return { useCache: { remote: { handler: 'redis', url }, buildId } }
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
    app = await createApp(sharedThrough(REDIS_URL, buildId), onCleanup)
    const appBehindProxy = await createApp(sharedThrough(proxy.url, buildId), onCleanup)
    record = join(app, 'record.txt')
    await setRecord('initial')
    ;[first, second] = await Promise.all([
      startInstance(app, { USE_CACHE_INSTANCES_RECORD: record }, onCleanup),
      startInstance(appBehindProxy, { USE_CACHE_INSTANCES_RECORD: record }, onCleanup),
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
    first = await startInstance(app, { USE_CACHE_INSTANCES_RECORD: record }, onCleanup)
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
