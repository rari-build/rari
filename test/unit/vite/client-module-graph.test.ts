import type { Plugin } from 'vite-plus'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isRecord } from '@rari/shared/utils/type-guards'
import { rari } from '@rari/vite'
import { ServerComponentBuilder } from '@rari/vite/server/build'
import { createBuilder } from 'vite-plus'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const HEADER =
  "'use client'\nimport { Logo } from './logo'\nexport function Header() { return Logo() }\n"
const LOGO =
  "import { letters } from './letters'\nexport function Logo() { return letters.join('') }\n"
const LETTERS = "export const letters = ['r-letter', 'a-letter']\n"
const PAGE =
  "import { Header } from './header'\nexport default function Page() { return Header() }\n"

let root = ''

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rari-client-graph-')))
  write('package.json', '{"name":"app","type":"module"}')
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

function write(file: string, content: string): string {
  const full = path.join(root, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
  return full
}

const headerEntry: Plugin = {
  name: 'header-entry',
  enforce: 'post',
  resolveId: id => (id === 'rari/runtime/call-server' ? '\0call-server' : undefined),
  load: id => (id === '\0call-server' ? 'export const callServer = () => undefined\n' : undefined),
  config: () => ({
    environments: {
      client: {
        build: {
          minify: false,
          rolldownOptions: {
            input: path.join(root, 'src/app/header.tsx'),
            preserveEntrySignatures: 'strict',
          },
        },
      },
    },
  }),
}

async function buildClient(files: Readonly<Record<string, string>>): Promise<string> {
  for (const [file, content] of Object.entries(files)) write(`src/app/${file}`, content)
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [rari({ projectRoot: root, proxy: false, router: false }), headerEntry],
  })
  await builder.build(builder.environments.client)
  const assets = path.join(root, 'dist/client/assets')
  return fs
    .readdirSync(assets)
    .filter(file => file.endsWith('.js'))
    .map(file => fs.readFileSync(path.join(assets, file), 'utf8'))
    .join('\n')
}

function loadPlugin() {
  const plugin = rari({ projectRoot: root, proxy: false, router: false }).find(
    ({ name }) => name === 'rari',
  )
  const call = async (hook: string, context: object, args: readonly unknown[]) => {
    const entry: unknown = plugin && Reflect.get(plugin, hook)
    const handler: unknown =
      typeof entry === 'object' && entry != null ? Reflect.get(entry, 'handler') : entry
    if (typeof handler !== 'function') throw new TypeError(`rari has no ${hook} hook`)
    const result: unknown = await Reflect.apply(handler, context, [...args])
    return result
  }
  return {
    transform: async (file: string, environment: string) => {
      const code = fs.readFileSync(file, 'utf8')
      const result = await call('transform', { environment: { name: environment } }, [code, file])
      if (result == null) return code
      if (!isRecord(result) || typeof result.code !== 'string')
        throw new TypeError('transform returned no code')
      return result.code
    },
    edit: async (file: string, content: string) => {
      fs.writeFileSync(file, content)
      await call('hotUpdate', { environment: { name: 'client' } }, [
        { type: 'update', file, server: {} },
      ])
    },
  }
}

describe('files a client component reaches through other files', () => {
  it('stay in the browser bundle', async () => {
    const code = await buildClient({
      'page.tsx': PAGE,
      'header.tsx': HEADER,
      'logo.tsx': LOGO,
      'letters.ts': LETTERS,
    })

    expect(code).toContain('r-letter')
  })

  it('stay in the browser bundle through longer chains, re-exports and lazy imports', async () => {
    const code = await buildClient({
      'page.tsx': PAGE,
      'header.tsx': HEADER,
      'logo.tsx':
        "import { lazy, letters } from './letters'\nexport function Logo() { return [lazy, letters] }\n",
      'letters.ts': "export * from './alphabet'\nexport const lazy = () => import('./lazy')\n",
      'alphabet.ts':
        "import { first } from './first'\nexport { second } from './second'\nexport const letters = [first]\n",
      'first.ts': "export const first = 'first-letter'\n",
      'second.ts': "export const second = 'second-letter'\n",
      'lazy.ts': "import { deep } from './deep'\nexport const value = deep\n",
      'deep.ts': "export const deep = 'deep-letter'\n",
    })

    expect(code).toContain('first-letter')
    expect(code).toContain('deep-letter')
  })

  it('stay in the browser bundle when a client component re-exports from them', async () => {
    const code = await buildClient({
      'page.tsx': PAGE,
      'header.tsx': `${HEADER}export { letters } from './letters'\n`,
      'logo.tsx': "export const Logo = () => 'logo'\n",
      'letters.ts': LETTERS,
    })

    expect(code).toContain('r-letter')
  })

  it('stay in the browser bundle through a re-export without spaces', async () => {
    const code = await buildClient({
      'page.tsx': PAGE,
      'header.tsx': HEADER.replace('./logo', './index'),
      'index.ts': "export*from'./logo'\n",
      'logo.tsx': LOGO,
      'letters.ts': LETTERS,
    })

    expect(code).toContain('r-letter')
  })

  it('can import each other in a circle', async () => {
    const code = await buildClient({
      'page.tsx': PAGE,
      'header.tsx': HEADER,
      'logo.tsx': LOGO,
      'letters.ts':
        "import { Logo } from './logo'\nexport const letters = ['r-letter']\nexport const again = () => Logo()\n",
    })

    expect(code).toContain('r-letter')
  })

  it('still turn server actions into references', async () => {
    const code = await buildClient({
      'page.tsx': PAGE,
      'header.tsx': HEADER,
      'logo.tsx': "import { save } from './middle'\nexport function Logo() { return save() }\n",
      'middle.ts': "import { store } from './actions'\nexport const save = () => store()\n",
      'actions.ts': "'use server'\nexport async function store() { return 'server-secret' }\n",
    })

    expect(code).toMatch(/createServerReference\("[^"]*actions[^"]*#store"/)
    expect(code).not.toContain('server-secret')
  })

  it('stay plain code on the server when a page shares them', async () => {
    const header = write('src/app/header.tsx', HEADER)
    const logo = write('src/app/logo.tsx', LOGO)
    const letters = write('src/app/letters.ts', LETTERS)
    const page = write(
      'src/app/page.tsx',
      "import { Header } from './header'\nimport { letters } from './letters'\nexport default function Page() { return [Header, letters] }\n",
    )
    const { transform } = loadPlugin()
    for (const file of [header, logo, letters]) await transform(file, 'client')

    const pageCode = await transform(page, 'rsc')
    expect(pageCode).toContain('registerClientReference')
    expect(pageCode).toContain("import { letters } from './letters'")
    expect(await transform(letters, 'rsc')).toContain("['r-letter', 'a-letter']")
    expect(await transform(letters, 'client')).toBe(LETTERS)
  })

  it('stay in the browser after an edit', async () => {
    const header = write('src/app/header.tsx', HEADER)
    const logo = write('src/app/logo.tsx', LOGO)
    const letters = write('src/app/letters.ts', LETTERS)
    const { edit, transform } = loadPlugin()
    for (const file of [header, logo, letters]) await transform(file, 'client')

    await edit(letters, "export const letters = ['edited']\n")
    expect(await transform(letters, 'client')).toContain("['edited']")
    await edit(logo, `${LOGO}export const edited = true\n`)
    expect(await transform(logo, 'client')).toContain('edited = true')
  })

  it('leave the browser once nothing on the client imports them', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const header = write('src/app/header.tsx', HEADER)
    const logo = write('src/app/logo.tsx', LOGO)
    const letters = write('src/app/letters.ts', LETTERS)
    const { edit, transform } = loadPlugin()
    for (const file of [header, logo, letters]) await transform(file, 'client')

    await edit(header, "'use client'\nexport function Header() { return 'header' }\n")
    await transform(header, 'client')

    expect(await transform(logo, 'client')).not.toContain('function Logo')
    expect(await transform(letters, 'client')).not.toContain('r-letter')
  })

  it('leave the browser once their importer is no longer a client component', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const header = write('src/app/header.tsx', HEADER)
    const logo = write('src/app/logo.tsx', LOGO)
    const { edit, transform } = loadPlugin()
    for (const file of [header, logo]) await transform(file, 'client')

    await edit(header, HEADER.replace("'use client'\n", ''))
    await transform(header, 'client')

    expect(await transform(logo, 'client')).not.toContain('function Logo')
  })

  it('leave the browser when their importer becomes a server file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const header = write('src/app/header.tsx', HEADER)
    const logo = write('src/app/logo.tsx', LOGO)
    const { edit, transform } = loadPlugin()
    for (const file of [header, logo]) await transform(file, 'client')

    await edit(header, HEADER.replace("'use client'\n", ''))

    expect(await transform(logo, 'client')).not.toContain('function Logo')
  })

  it('stay in the browser after their client importer is edited', async () => {
    const header = write('src/app/header.tsx', HEADER)
    const logo = write('src/app/logo.tsx', LOGO)
    const letters = write('src/app/letters.ts', LETTERS)
    const { edit, transform } = loadPlugin()
    for (const file of [header, logo, letters]) await transform(file, 'client')

    await edit(header, `${HEADER}export const edited = true\n`)

    expect(await transform(logo, 'client')).toContain('function Logo')
    expect(await transform(letters, 'client')).toContain('r-letter')
  })

  it('leave the browser when their importer becomes a server action file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const header = write('src/app/header.tsx', HEADER)
    const logo = write('src/app/logo.tsx', LOGO)
    const letters = write('src/app/letters.ts', LETTERS)
    const { edit, transform } = loadPlugin()
    for (const file of [header, logo, letters]) await transform(file, 'client')

    await edit(logo, `'use server'\n${LOGO.replace('function', 'async function')}`)
    await transform(logo, 'client')

    expect(await transform(letters, 'client')).not.toContain('r-letter')
  })

  it('stay in the browser while another client component still imports them', async () => {
    const header = write('src/app/header.tsx', HEADER)
    const footer = write('src/app/footer.tsx', HEADER.replace('Header', 'Footer'))
    const logo = write('src/app/logo.tsx', LOGO)
    const letters = write('src/app/letters.ts', LETTERS)
    const { edit, transform } = loadPlugin()
    for (const file of [header, footer, logo, letters]) await transform(file, 'client')

    await edit(header, "'use client'\nexport function Header() { return 'header' }\n")
    await transform(header, 'client')

    expect(await transform(logo, 'client')).toContain('function Logo')
    expect(await transform(letters, 'client')).toContain('r-letter')
  })

  it('leave out server files no client component imports', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const page = write('src/app/page.tsx', PAGE)
    const { transform } = loadPlugin()

    expect(await transform(page, 'client')).not.toContain('function Page')
    expect(warn).toHaveBeenCalledOnce()
  })
})

describe('server files that import each other', () => {
  function isClientOnly(file: string, files: Readonly<Record<string, string>>): boolean {
    for (const [name, content] of Object.entries(files)) write(`src/${name}`, content)
    const builder = new ServerComponentBuilder(root, { alias: {} })
    builder.buildImportGraph(path.join(root, 'src'))
    return builder.isOnlyImportedByClientComponents(path.join(root, 'src', file))
  }

  const circle = { 'a.ts': "import './b'\n", 'b.ts': "import './a'\n" }
  const client = { 'client.tsx': "'use client'\nimport './a'\n" }

  it('are not client-only when no client component imports them', () => {
    expect(isClientOnly('a.ts', circle)).toBe(false)
  })

  it('are client-only when only a client component imports them', () => {
    expect(isClientOnly('b.ts', { ...circle, ...client })).toBe(true)
  })

  it('are not client-only when a page imports them too', () => {
    expect(isClientOnly('a.ts', { ...circle, ...client, 'page.tsx': "import './b'\n" })).toBe(false)
  })
})
