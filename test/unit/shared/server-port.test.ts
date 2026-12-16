import { once } from 'node:events'
import { createServer } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const releases: Array<() => Promise<void>> = []

async function occupy(port = 0, host = '127.0.0.1'): Promise<number> {
  const server = createServer()
  server.listen(port, host)
  await once(server, 'listening')
  releases.push(async () => {
    if (!server.listening) return
    server.close()
    await once(server, 'close')
  })
  const address = server.address()
  if (address == null || typeof address === 'string') throw new Error('expected a port')
  return address.port
}

async function loadServerPort() {
  vi.resetModules()
  return import('@rari/shared/utils/server-port')
}

describe('rari dev server port', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    await Promise.all(releases.splice(0).map(async release => release()))
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('keeps using the claimed port', async () => {
    vi.stubEnv('PORT', '')
    const { claimRariServerPort, getRariServerPort, getRariServerUrl } = await loadServerPort()

    const port = await claimRariServerPort()
    expect(port).toBeGreaterThanOrEqual(3000)
    expect(getRariServerPort()).toBe(port)
    expect(getRariServerUrl()).toBe(`http://localhost:${port}`)

    await occupy(port)
    expect(await claimRariServerPort()).toBe(port)
  })

  it('moves past a default port that is in use', async () => {
    vi.stubEnv('PORT', '')
    const first = await (await loadServerPort()).claimRariServerPort()
    await occupy(first)

    const { claimRariServerPort } = await loadServerPort()
    expect(await claimRariServerPort()).toBeGreaterThan(first)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Port 3000 is in use'))
  })

  it.each(['127.0.0.1', '0.0.0.0'])('rejects a PORT already taken on %s', async host => {
    vi.stubEnv('PORT', String(await occupy(0, host)))
    const { claimRariServerPort } = await loadServerPort()
    await expect(claimRariServerPort()).rejects.toThrow('(from PORT) is already in use')
  })

  it('waits for a port to be released', async () => {
    const port = await occupy()
    const { waitForPortToFree } = await loadServerPort()
    expect(await waitForPortToFree(port, 0)).toBe(false)

    setTimeout(() => {
      void releases[0]()
    }, 50)
    expect(await waitForPortToFree(port, 5000)).toBe(true)
  })
})
