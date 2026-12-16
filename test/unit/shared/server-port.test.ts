import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const VITE_PORT = 5173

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

function failBindingTo(failingHost: string, code: string, failingPort?: number): void {
  vi.doMock('node:net', () => ({
    createServer: () => {
      const probe = new EventEmitter()
      return Object.assign(probe, {
        listen: (
          { host, port }: Readonly<{ host: string; port: number }>,
          onListening: () => void,
        ) => {
          const fails = host === failingHost && port === (failingPort ?? port)
          if (fails) probe.emit('error', Object.assign(new Error(code), { code }))
          else onListening()
        },
        close: (onClosed: () => void) => {
          onClosed()
        },
      })
    },
  }))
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
    vi.doUnmock('node:net')
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('keeps using the claimed port', async () => {
    vi.stubEnv('PORT', '')
    const { claimRariServerPort, getRariServerPort, getRariServerUrl } = await loadServerPort()

    const port = await claimRariServerPort({ port: VITE_PORT })
    expect(port).toBeGreaterThanOrEqual(3000)
    expect(getRariServerPort()).toBe(port)
    expect(getRariServerUrl()).toBe(`http://localhost:${port}`)

    await occupy(port)
    expect(await claimRariServerPort({ port: VITE_PORT })).toBe(port)
  })

  it('moves past a default port that is in use', async () => {
    vi.stubEnv('PORT', '')
    const first = await (await loadServerPort()).claimRariServerPort({ port: VITE_PORT })
    await occupy(first)

    const { claimRariServerPort } = await loadServerPort()
    expect(await claimRariServerPort({ port: VITE_PORT })).toBeGreaterThan(first)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Port 3000 is not available'))
  })

  it.each(['127.0.0.1', '0.0.0.0'])('rejects a PORT already taken on %s', async host => {
    vi.stubEnv('PORT', String(await occupy(0, host)))
    const { claimRariServerPort } = await loadServerPort()
    await expect(claimRariServerPort({ port: VITE_PORT })).rejects.toThrow(
      '(from PORT) is already in use',
    )
  })

  it('leaves the port Vite will use alone', async () => {
    vi.stubEnv('PORT', '')
    const first = await (await loadServerPort()).claimRariServerPort({ port: VITE_PORT })
    expect(await (await loadServerPort()).claimRariServerPort({ port: first })).toBeGreaterThan(
      first,
    )

    vi.stubEnv('PORT', String(first))
    const { claimRariServerPort } = await loadServerPort()
    await expect(claimRariServerPort({ port: first })).rejects.toThrow(
      'also the port Vite will use',
    )
  })

  it.each([
    ['127.0.0.1', 'EACCES'],
    ['127.0.0.1', 'EADDRNOTAVAIL'],
    ['::1', 'EACCES'],
  ])('reports an unexpected bind failure on %s: %s', async (host, code) => {
    failBindingTo(host, code)
    const { waitForPortToFree } = await loadServerPort()
    await expect(waitForPortToFree(3000, 0)).rejects.toThrow(code)
  })

  it.each(['EADDRNOTAVAIL', 'EAFNOSUPPORT'])('ignores missing IPv6 support: %s', async code => {
    failBindingTo('::1', code)
    const { waitForPortToFree } = await loadServerPort()
    expect(await waitForPortToFree(3000, 0)).toBe(true)
  })

  it.each([
    ['another address is taken', '127.0.0.1', { host: '::1' }],
    ['strictPort keeps Vite on its port', 'localhost', { strictPort: true }],
    ['Vite reports its own bind error', '0.0.0.0', { host: '0.0.0.0' }, 'EACCES'],
  ])(
    'accepts the next port as PORT when %s',
    async (_label, host, options, code = 'EADDRINUSE') => {
      failBindingTo(host, code, 4000)
      vi.stubEnv('PORT', '4001')
      const { claimRariServerPort } = await loadServerPort()
      expect(await claimRariServerPort({ port: 4000, ...options })).toBe(4001)
    },
  )

  it.each([
    ['localhost', {}],
    ['::1', { host: '::1' }],
    ['0.0.0.0', { host: true }],
  ])('rejects the next port as PORT when Vite will move off %s', async (host, options) => {
    failBindingTo(host, 'EADDRINUSE', 4000)
    vi.stubEnv('PORT', '4001')
    const { claimRariServerPort } = await loadServerPort()
    await expect(claimRariServerPort({ port: 4000, ...options })).rejects.toThrow(
      'also the port Vite will use',
    )
  })

  it('stops waiting when aborted', async () => {
    const port = await occupy()
    const { waitForPortToFree } = await loadServerPort()
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => {
      controller.abort()
    }, 50)
    expect(await waitForPortToFree(port, 10_000, controller.signal)).toBe(false)
    expect(Date.now() - started).toBeLessThan(5000)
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
