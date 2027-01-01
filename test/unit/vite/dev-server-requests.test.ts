import type { ViteDevServer } from 'vite-plus'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { isRecord } from '@rari/shared/utils/type-guards'
import { rari } from '@rari/vite'
import { HMRCoordinator } from '@rari/vite/hmr/coordinator'
import { ServerComponentBuilder } from '@rari/vite/server/build'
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

const CLIENT_IMPORT_FILES = {
  'letters.ts': `export const letters = 'before'`,
  'logo.tsx': `import { letters } from './letters'
export function Logo() { return <b>{letters}</b> }`,
  'label.ts': `export const label = 'before'`,
  'header.tsx': `'use client'
import { label } from './label'
import { Logo } from './logo'
export function Header() { return <p title="before">{label}<Logo /></p> }`,
  'server-only.ts': `export const text = 'before'`,
}

const LIVE_DIRS = ['src/app/live', 'src/live']
const LIVE_FILES = LIVE_DIRS.flatMap(dir =>
  Object.entries(CLIENT_IMPORT_FILES).map(([name, source]) => [`${dir}/${name}`, source] as const),
)

const APP_FILES = {
  'vite.config.mjs': 'export default () => globalThis.createRariTestConfig()',
  'src/components/Greeting.tsx': 'export default function Greeting() { return <p>hi</p> }',
  'src/components/Counter.tsx': `'use client'
export default function Counter() { return <button>0</button> }`,
  'src/app/globals.css': 'p { color: red }',
  'src/app/extra.css': 'p { margin: 0 }',
  'src/app/layout.tsx': `import './globals.css'
export default function Layout({ children }) { return <main>{children}</main> }`,
  'src/app/docs/docs.css': 'p { padding: 0 }',
  'src/app/docs/layout.tsx': `import './docs.css'
export default function Docs({ children }) { return <section>{children}</section> }`,
  'src/app/client/page.tsx': `'use client'
export default function Page() { return <h1>before</h1> }`,
  'src/app/page.tsx': 'export default function Page() { return <h1>home</h1> }',
  'src/app/api/hello/route.ts': `export function GET() { return new Response('hello') }`,
}

const NESTED_LAYOUT = `import '../extra.css'
export default function Blog({ children }) { return <section>{children}</section> }`

const RELOAD_CLIENT_CODE = '/_rari/hmr reload-client-components'

function isLayoutCssReload(payload: unknown): boolean {
  return isRecord(payload) && payload.type === 'full-reload' && payload.path == null
}

function updatedPaths(payload: unknown): string[] {
  if (!isRecord(payload) || payload.type !== 'update' || !Array.isArray(payload.updates)) return []
  return payload.updates.flatMap((update: unknown) =>
    isRecord(update) && typeof update.path === 'string' ? [update.path] : [],
  )
}

function parseAccepted(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : []
}

function isLayoutCssUpdate(body: unknown): boolean {
  return typeof body === 'string' && body.includes('set-layout-css')
}

function interceptFirstLayoutCssUpdate(intercept: () => Promise<void>): void {
  const realFetch = globalThis.fetch
  let intercepted = false
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!intercepted && isLayoutCssUpdate(init?.body)) {
      intercepted = true
      await intercept()
    }
    return realFetch(url, init)
  })
}

describe.skipIf(process.platform === 'win32')('requests from the Vite plugin', () => {
  let root: string
  let server: ViteDevServer

  const accepted = async (): Promise<string[]> => {
    const url = getRariDevServer(server.config)?.url
    return url == null ? [] : parseAccepted(await (await fetch(`${url}/accepted`)).json())
  }
  const POLL = { timeout: 10_000, interval: 50 }
  const layoutCssUpdates = async (): Promise<string[]> =>
    (await accepted()).flatMap(line => line.split('/_rari/hmr set-layout-css ').slice(1))
  const servedClientCode = async (component: string): Promise<string> => {
    const dist = path.join(root, 'dist')
    const manifest: unknown = JSON.parse(
      await readFile(path.join(dist, 'ssr/manifest.json'), 'utf8'),
    )
    const entry = isRecord(manifest) ? manifest[component] : undefined
    if (!isRecord(entry) || typeof entry.bundlePath !== 'string')
      throw new TypeError(`${component} has no server bundle`)
    return readFile(path.join(dist, entry.bundlePath), 'utf8')
  }
  const saveFile = async (name: string, source: string, event = 'change'): Promise<void> => {
    const file = path.join(root, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(`${file}.tmp`, source)
    await rename(`${file}.tmp`, file)
    server.watcher.emit(event, file)
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'rari-dev-requests-')))
    for (const [name, source] of [...Object.entries(APP_FILES), ...LIVE_FILES]) {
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
      const saveLayout = async (source: string) => saveFile('src/app/layout.tsx', source)
      const updates = () =>
        sent.mock.calls.filter(([event]) => event === 'rari:server-component-updated').length

      await saveLayout(APP_FILES['src/app/layout.tsx'].replaceAll('main', 'section'))
      await expect.poll(updates, POLL).toBeGreaterThan(0)
      expect(reloads()).toBe(0)

      await saveLayout(`import './extra.css'\n${APP_FILES['src/app/layout.tsx']}`)
      await expect.poll(reloads, POLL).toBe(1)
      expect(invalidated).toHaveBeenCalledWith(entry)
      expect(await layoutCssUpdates()).toEqual([
        '/src/app/docs/docs.css,/src/app/extra.css,/src/app/globals.css',
      ])

      await saveLayout(APP_FILES['src/app/layout.tsx'])
      await expect.poll(reloads, POLL).toBe(2)
      expect((await layoutCssUpdates()).at(-1)).toBe('/src/app/docs/docs.css,/src/app/globals.css')
    },
  )

  it('drop the stylesheets of a deleted layout', { timeout: 30_000 }, async () => {
    const rebuild = vi.spyOn(HMRCoordinator.prototype, 'rebuildAndNotifyNow')
    const sent = vi.spyOn(server.environments.client.hot, 'send')
    const reloads = () => sent.mock.calls.filter(([payload]) => isLayoutCssReload(payload)).length

    const deleted = path.join(root, 'src/app/docs/layout.tsx')
    await rm(deleted)
    server.watcher.emit('unlink', deleted)
    await expect.poll(reloads, POLL).toBe(1)
    expect(await layoutCssUpdates()).toEqual(['/src/app/globals.css'])
    expect(rebuild).not.toHaveBeenCalled()
  })

  it(
    'end with the newest stylesheets when layouts change together',
    { timeout: 30_000 },
    async () => {
      const sent = vi.spyOn(server.environments.client.hot, 'send')
      const updated = () =>
        sent.mock.calls.filter(([event]) => event === 'rari:server-component-updated').length
      const firstUpdate = Promise.withResolvers<void>()
      const firstUpdateStarted = vi.fn<() => Promise<void>>(async () => firstUpdate.promise)
      interceptFirstLayoutCssUpdate(firstUpdateStarted)

      await saveFile('src/app/blog/layout.tsx', NESTED_LAYOUT, 'add')
      await expect.poll(() => firstUpdateStarted.mock.calls.length, POLL).toBe(1)
      const before = updated()
      await saveFile(
        'src/app/layout.tsx',
        APP_FILES['src/app/layout.tsx'].replace("import './globals.css'", ''),
      )
      await expect.poll(updated, POLL).toBeGreaterThan(before)
      await setTimeout(200)
      firstUpdate.resolve()

      await expect
        .poll(layoutCssUpdates, POLL)
        .toEqual([
          '/src/app/docs/docs.css,/src/app/extra.css,/src/app/globals.css',
          '/src/app/docs/docs.css,/src/app/extra.css',
        ])
    },
  )

  it('send the stylesheets again after an update fails', { timeout: 30_000 }, async () => {
    const failedUpdate = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('offline'))
    interceptFirstLayoutCssUpdate(failedUpdate)

    await saveFile('src/app/blog/layout.tsx', NESTED_LAYOUT, 'add')
    await expect.poll(() => failedUpdate.mock.calls.length, POLL).toBe(1)
    await saveFile('src/app/blog/layout.tsx', NESTED_LAYOUT)
    await expect
      .poll(layoutCssUpdates, POLL)
      .toEqual(['/src/app/docs/docs.css,/src/app/extra.css,/src/app/globals.css'])
  })

  it('edits to a client page update it as client code', { timeout: 30_000 }, async () => {
    const page = 'src/app/client/page.tsx'
    const { client } = server.environments
    await expect.poll(accepted, POLL).toContainEqual(expect.stringContaining('register-client'))
    await client.transformRequest(`/${page}`)
    const sent = vi.spyOn(client.hot, 'send')
    const rebuild = vi.spyOn(ServerComponentBuilder.prototype, 'rebuildComponent')

    await saveFile(page, APP_FILES[page].replace('before', 'after'))
    await expect
      .poll(() => sent.mock.calls.flatMap(([payload]) => updatedPaths(payload)), POLL)
      .toContain(`/${page}`)
    await expect.poll(accepted, POLL).toContain(RELOAD_CLIENT_CODE)
    expect(await servedClientCode(page)).toContain('after')
    expect(rebuild).not.toHaveBeenCalled()
  })

  it(
    'a new client component is ready before the page that uses it',
    {
      timeout: 30_000,
    },
    async () => {
      await expect.poll(accepted, POLL).toContainEqual(expect.stringContaining('register-client'))
      const { moduleGraph } = server.environments.client
      const entry = await moduleGraph.ensureEntryFromUrl('virtual:rari-entry-client.ts')
      const invalidated = vi.spyOn(moduleGraph, 'invalidateModule')
      await writeFile(
        path.join(root, 'src/app/fresh.tsx'),
        `'use client'\nexport const Fresh = () => 'fresh'`,
      )
      await saveFile(
        'src/app/page.tsx',
        `import { Fresh } from './fresh'\nexport default function Page() { return <Fresh /> }`,
      )

      const updates = async () =>
        (await accepted()).filter(line => /reload-(?:client-)?component/.test(line))
      await expect
        .poll(updates, POLL)
        .toContainEqual(expect.stringContaining('/_rari/hmr reload-component app/page'))
      expect((await updates())[0]).toBe(RELOAD_CLIENT_CODE)
      expect(await servedClientCode('src/app/fresh.tsx')).toContain('fresh')
      expect(invalidated).toHaveBeenCalledWith(entry)
    },
  )

  it(
    'a page follows an imported component to client code and back',
    { timeout: 30_000 },
    async () => {
      const PAGE = 'src/app/page.tsx'
      const part = (text: string) => `export const Part = () => <i>${text}</i>`
      const servedPage = async () => {
        const line = (await accepted()).findLast(entry =>
          entry.includes('reload-component app/page'),
        )
        const id = line?.split(' ').at(-1)
        return id == null ? '' : readFile(path.join(root, `dist/server/${id}.js`), 'utf8')
      }
      await expect.poll(accepted, POLL).toContainEqual(expect.stringContaining('register-client'))

      await saveFile('src/app/part.tsx', part('one'), 'add')
      await saveFile(
        PAGE,
        `import { Part } from './part'\nexport default function Page() { return <Part /> }`,
      )
      await expect.poll(servedPage, POLL).toContain('"one"')

      await saveFile('src/app/part.tsx', `'use client'\n${part('two')}`)
      await expect.poll(servedPage, POLL).toContain('registerClientReference')

      await saveFile('src/app/part.tsx', part('three'))
      await expect.poll(servedPage, POLL).toContain('"three"')
    },
  )

  it(
    'client code the server could not load is retried from a new file',
    { timeout: 30_000 },
    async () => {
      const counter = 'src/components/Counter.tsx'
      const bundlePath = async () => {
        const manifest: unknown = JSON.parse(
          await readFile(path.join(root, 'dist/ssr/manifest.json'), 'utf8'),
        )
        const entry = isRecord(manifest) ? manifest[counter] : undefined
        return isRecord(entry) ? entry.bundlePath : undefined
      }
      await expect.poll(accepted, POLL).toContainEqual(expect.stringContaining('register-client'))
      const realFetch = globalThis.fetch
      const reloads: unknown[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const response = await realFetch(url, init)
        if (typeof init?.body !== 'string' || !init.body.includes('reload-client-components'))
          return response
        reloads.push(await bundlePath())
        return Response.json({ success: true, failed: reloads.length === 1 ? [counter] : [] })
      })

      await saveFile(counter, APP_FILES[counter])
      await expect.poll(() => reloads.length, POLL).toBeGreaterThan(0)
      await saveFile(counter, APP_FILES[counter])
      await expect.poll(() => reloads.length, POLL).toBeGreaterThan(1)

      expect(reloads[1]).not.toBe(reloads[0])
    },
  )

  it(
    'the list of client exports is updated even when the code is not',
    { timeout: 30_000 },
    async () => {
      const rebuild = vi.spyOn(ServerComponentBuilder.prototype, 'rebuildSSRClientComponents')
      await expect.poll(accepted, POLL).toContainEqual(expect.stringContaining('register-client'))
      await saveFile('src/components/Counter.tsx', APP_FILES['src/components/Counter.tsx'])
      await expect.poll(accepted, POLL).toContain(RELOAD_CLIENT_CODE)
      const builder = rebuild.mock.contexts.find(
        context => context instanceof ServerComponentBuilder,
      )
      if (builder == null) throw new Error('the client components were not rebuilt')
      const counter = path.join(root, 'src/components/Counter.tsx')

      expect(await builder.rebuildSSRClientComponents()).toBe(false)
      builder.recordClientComponent(counter, `'use client'\nexport function Renamed() {}`)
      expect(await builder.rebuildSSRClientComponents()).toBe(true)
      expect(
        await readFile(path.join(root, 'dist/server/client-reference-manifest.json'), 'utf8'),
      ).toContain('src/components/Counter.tsx#Renamed')
    },
  )

  describe.each(LIVE_DIRS)('edits in %s', dir => {
    const edit = async (name: keyof typeof CLIENT_IMPORT_FILES): Promise<() => string[]> => {
      const { client } = server.environments
      await expect
        .poll(accepted, POLL)
        .toContainEqual(expect.stringContaining('/_rari/register-client Counter'))
      for (const file of ['header.tsx', 'label.ts', 'logo.tsx', 'letters.ts'])
        await client.transformRequest(`/${dir}/${file}`)
      const sent = vi.spyOn(client.hot, 'send')
      await saveFile(`${dir}/${name}`, CLIENT_IMPORT_FILES[name].replace('before', 'after'))
      return () => sent.mock.calls.flatMap(([payload]) => updatedPaths(payload))
    }

    it.each([
      ['header.tsx', 'header.tsx'],
      ['label.ts', 'header.tsx'],
      ['letters.ts', 'logo.tsx'],
    ] as const)('to %s update the open page', { timeout: 30_000 }, async (name, updated) => {
      const paths = await edit(name)

      await expect.poll(paths, POLL).toContain(`/${dir}/${updated}`)
    })

    it.each(['header.tsx', 'label.ts', 'letters.ts'] as const)(
      'to %s reach the HTML the server sends',
      { timeout: 30_000 },
      async name => {
        await edit(name)

        await expect.poll(accepted, POLL).toContain(RELOAD_CLIENT_CODE)
        const served = await servedClientCode(`${dir}/header.tsx`)
        expect(served.match(/before/g)).toHaveLength(2)
        expect(served.match(/after/g)).toHaveLength(1)
      },
    )

    it(
      'to a plain file never load client components as server code',
      {
        timeout: 30_000,
      },
      async () => {
        const rebuild = vi.spyOn(ServerComponentBuilder.prototype, 'rebuildComponent')
        await edit('label.ts')

        await expect.poll(() => rebuild.mock.calls.length, POLL).toBeGreaterThan(0)
        await expect.poll(accepted, POLL).toContain(RELOAD_CLIENT_CODE)
        const rebuilt = new Set(rebuild.mock.calls.map(([file]) => path.relative(root, file)))
        expect(rebuilt).toEqual(new Set([`${dir}/label.ts`]))
      },
    )

    it('to a file only the server uses stay out of the browser', { timeout: 30_000 }, async () => {
      const rebuild = vi.spyOn(HMRCoordinator.prototype, 'handleServerComponentUpdate')
      const sent = vi.spyOn(server.environments.client.hot, 'send')
      const paths = await edit('server-only.ts')

      await expect.poll(() => rebuild.mock.calls.length, POLL).toBeGreaterThan(0)
      await setTimeout(200)
      expect(paths()).toEqual([])
      expect(sent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'full-reload' }))
    })
  })
})
