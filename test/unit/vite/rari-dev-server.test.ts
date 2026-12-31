import { once } from 'node:events'
import { createServer } from 'node:net'
import process from 'node:process'
import {
  getRariDevServer,
  RariDevServer,
  setRariDevServer,
} from '@rari/vite/server/rari-dev-server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const LISTEN_AND_REPORT = `
  const server = require('node:net').createServer()
  server.once('error', () => process.exit(1))
  server.listen(Number(process.argv[1]), '127.0.0.1', () => {
    console.log('rari dev server listening on http://127.0.0.1:' + server.address().port)
  })
`
const STOPS_SLOWLY = `
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300))
  ${LISTEN_AND_REPORT}
`

async function unusedPort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  server.close()
  await once(server, 'close')
  if (address == null || typeof address === 'string') throw new Error('expected a TCP address')
  return address.port
}

describe('rari dev server', () => {
  const servers: RariDevServer[] = []

  function createDevServer(): RariDevServer {
    const server = new RariDevServer()
    servers.push(server)
    return server
  }

  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  async function run(server: RariDevServer, script: string, port = 0): Promise<string | null> {
    return server.start(process.execPath, ['-e', script, String(port)], {})
  }

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
    vi.restoreAllMocks()
  })

  it('uses the address its own process reports', async () => {
    const first = createDevServer()
    const second = createDevServer()
    const urls = await Promise.all([run(first, LISTEN_AND_REPORT), run(second, LISTEN_AND_REPORT)])

    for (const url of urls) expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(urls[1]).not.toBe(urls[0])
    expect([first.url, second.url]).toEqual(urls)
  })

  it('gives its process the token its requests carry', async () => {
    const first = createDevServer()
    const second = createDevServer()
    const firstToken = first.requestHeaders['x-rari-dev-token']
    const script = `if (process.env.RARI_DEV_TOKEN !== '${firstToken}') process.exit(1)
      ${LISTEN_AND_REPORT}`

    expect(firstToken).toMatch(/^[0-9a-f]{64}$/)
    expect(await run(first, script)).not.toBeNull()
    expect(await run(second, script)).toBeNull()
  })

  it('holds a pipe open that closes with this process', async () => {
    const script = `if (process.env.RARI_EXIT_WITH_PARENT !== '1') process.exit(1)
      process.stdin.on('end', () => process.exit(1)).resume()
      setTimeout(() => { ${LISTEN_AND_REPORT} }, 200)`

    expect(await run(createDevServer(), script)).not.toBeNull()
  })

  it('has no address until the process reports one', async () => {
    const server = createDevServer()
    const started = run(server, 'setInterval(() => {}, 1000)')
    expect(await server.waitForUrl(200)).toBeNull()

    server.close()
    expect(await started).toBeNull()
  })

  it('forgets the address when the process exits', async () => {
    const server = createDevServer()
    await run(server, `${LISTEN_AND_REPORT}; setTimeout(() => process.exit(3), 300)`)
    expect(server.url).not.toBeNull()

    await vi.waitFor(() => {
      expect(server.url).toBeNull()
    }, 5000)
    expect(await server.waitForUrl(60_000)).toBeNull()
  })

  it('reports no address when the port is taken or the program is missing', async () => {
    const port = await unusedPort()
    await run(createDevServer(), LISTEN_AND_REPORT, port)

    expect(await run(createDevServer(), LISTEN_AND_REPORT, port)).toBeNull()
    expect(await createDevServer().start('/missing/rari', [], {})).toBeNull()
  })

  it('waits for the previous process before reusing its port', async () => {
    const port = await unusedPort()
    const previous = createDevServer()
    await run(previous, STOPS_SLOWLY, port)
    previous.close()

    expect(await run(createDevServer(), LISTEN_AND_REPORT, port)).toBe(`http://127.0.0.1:${port}`)
  })

  it('does not start once closed', async () => {
    const server = createDevServer()
    server.close()
    expect(await run(server, LISTEN_AND_REPORT)).toBeNull()
  })

  it('does not block later servers when closed as its program fails to start', async () => {
    const failing = createDevServer()
    const closeRightAfterSpawn = {
      get env() {
        queueMicrotask(() => {
          failing.close()
        })
        return process.env
      },
    }
    expect(await failing.start('/missing/rari', [], closeRightAfterSpawn)).toBeNull()

    expect(await run(createDevServer(), LISTEN_AND_REPORT)).not.toBeNull()
  })

  it('looks up the address by Vite config', async () => {
    const config = {}
    const server = createDevServer()
    expect(getRariDevServer(config)?.url ?? null).toBeNull()

    setRariDevServer(config, server)
    expect(getRariDevServer(config)?.url ?? null).toBeNull()
    const url = await run(server, LISTEN_AND_REPORT)
    expect(getRariDevServer(config)?.url ?? null).toBe(url)
  })
})
