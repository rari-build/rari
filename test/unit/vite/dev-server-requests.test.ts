import type { ViteDevServer } from 'vite-plus'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { isRecord } from '@rari/shared/utils/type-guards'
import { rari } from '@rari/vite'
import { getRariDevServer } from '@rari/vite/server/rari-dev-server'
import { createServer } from 'vite-plus'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const binary = vi.hoisted(() => ({ path: '' }))

vi.mock('@rari/cli/platform', () => ({
  getBinaryPath: () => binary.path,
  getInstallationInstructions: () => '',
}))

const NODE_MODULES = path.resolve('node_modules')

const TOKEN_CHECKING_SERVER = `#!${process.execPath}
if (process.argv[2] === 'scan-images') {
  console.log('{"images":[]}')
  process.exit()
}
const accepted = []
const server = require('node:http').createServer((request, response) => {
  if (request.url === '/accepted') return response.end(JSON.stringify(accepted))
  let body = ''
  request.on('data', chunk => (body += chunk))
  request.on('end', () => {
    if (request.headers['x-rari-dev-token'] !== process.env.RARI_DEV_TOKEN) {
      response.statusCode = 403
      return response.end()
    }
    const { action, component_id, filePath, hrefs } = JSON.parse(body)
    accepted.push([request.url, action, component_id ?? filePath ?? hrefs].filter(Boolean).join(' '))
    response.end(JSON.stringify({ success: true }))
  })
})
server.listen(0, '127.0.0.1', () => {
  console.log('rari dev server listening on http://127.0.0.1:' + server.address().port)
})
`

const APP_FILES = {
  'vite.config.mjs': 'export default () => globalThis.createRariTestConfig()',
  'src/components/Greeting.tsx': 'export default function Greeting() { return <p>hi</p> }',
  'src/components/Counter.tsx': `'use client'
export default function Counter() { return <button>0</button> }`,
  'src/app/globals.css': 'p { color: red }',
  'src/app/extra.css': 'p { margin: 0 }',
  'src/app/layout.tsx': `import './globals.css'
export default function Layout({ children }) { return <main>{children}</main> }`,
  'src/app/page.tsx': 'export default function Page() { return <h1>home</h1> }',
  'src/app/api/hello/route.ts': `export function GET() { return new Response('hello') }`,
}

function isLayoutCssReload(payload: unknown): boolean {
  return isRecord(payload) && payload.type === 'full-reload' && payload.path == null
}

function parseAccepted(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : []
}

describe.skipIf(process.platform === 'win32')('requests from the Vite plugin', () => {
  let root: string
  let server: ViteDevServer

  const accepted = async (): Promise<string[]> => {
    const url = getRariDevServer(server.config)?.url
    return url == null ? [] : parseAccepted(await (await fetch(`${url}/accepted`)).json())
  }
  const POLL = { timeout: 10_000, interval: 50 }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'rari-dev-requests-')))
    for (const [name, source] of Object.entries(APP_FILES)) {
      const file = path.join(root, name)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, source)
    }
    await symlink(NODE_MODULES, path.join(root, 'node_modules'))
    binary.path = path.join(root, 'rari')
    await writeFile(binary.path, TOKEN_CHECKING_SERVER, { mode: 0o755 })
    vi.stubGlobal('createRariTestConfig', () => ({ plugins: [rari({ projectRoot: root })] }))
    vi.spyOn(process, 'cwd').mockReturnValue(root)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    server = await createServer({
      root,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
    })
    await server.listen()
  })

  afterEach(async () => {
    await server.close()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  it('carry the token the rari server expects', { timeout: 30_000 }, async () => {
    await expect
      .poll(accepted, POLL)
      .toContainEqual(expect.stringContaining('/_rari/register components/Greeting_'))
    await expect
      .poll(accepted, POLL)
      .toContainEqual(expect.stringContaining('/_rari/register-client Counter'))

    server.watcher.emit('change', path.join(root, 'src/app/api/hello/route.ts'))
    await expect
      .poll(accepted, POLL)
      .toContainEqual(expect.stringContaining('/_rari/hmr invalidate-api-route api/hello/route.ts'))
  })

  it('are refused when they come through the Vite proxy', { timeout: 30_000 }, async () => {
    await expect
      .poll(accepted, POLL)
      .toContainEqual(expect.stringContaining('/_rari/register components/Greeting_'))
    await expect
      .poll(accepted, POLL)
      .toContainEqual(expect.stringContaining('/_rari/register-client Counter'))
    const before = await accepted()

    const response = await fetch(new URL('/_rari/register', server.resolvedUrls?.local[0]), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ component_id: 'probe', component_code: '' }),
    })

    expect(response.status).toBe(403)
    expect(await accepted()).toEqual(before)
  })

  it(
    'reload the page when the stylesheets a layout imports change',
    { timeout: 30_000 },
    async () => {
      const client = server.environments.client
      const entry = await client.moduleGraph.ensureEntryFromUrl('virtual:rari-entry-client.ts')
      const invalidated = vi.spyOn(client.moduleGraph, 'invalidateModule')
      const sent = vi.spyOn(client.hot, 'send')
      const reloads = () => sent.mock.calls.filter(([payload]) => isLayoutCssReload(payload)).length
      const layout = path.join(root, 'src/app/layout.tsx')
      const saveLayout = async (source: string) => {
        await writeFile(`${layout}.tmp`, source)
        await rename(`${layout}.tmp`, layout)
        server.watcher.emit('change', layout)
      }
      const layoutCssUpdates = async () =>
        (await accepted()).flatMap(line => line.split('/_rari/hmr set-layout-css ').slice(1))
      const updates = () =>
        sent.mock.calls.filter(([event]) => event === 'rari:server-component-updated').length

      await saveLayout(APP_FILES['src/app/layout.tsx'].replaceAll('main', 'section'))
      await expect.poll(updates, POLL).toBeGreaterThan(0)
      expect(reloads()).toBe(0)

      await saveLayout(`import './extra.css'\n${APP_FILES['src/app/layout.tsx']}`)
      await expect.poll(reloads, POLL).toBe(1)
      expect(invalidated).toHaveBeenCalledWith(entry)
      expect(await layoutCssUpdates()).toEqual(['/src/app/extra.css,/src/app/globals.css'])

      await saveLayout(APP_FILES['src/app/layout.tsx'])
      await expect.poll(reloads, POLL).toBe(2)
      expect((await layoutCssUpdates()).at(-1)).toBe('/src/app/globals.css')
    },
  )
})
