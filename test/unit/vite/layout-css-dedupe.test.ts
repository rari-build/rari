import type { Plugin } from 'vite-plus'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isRecord } from '@rari/shared/utils/type-guards'
import { rari } from '@rari/vite'
import { ServerComponentBuilder } from '@rari/vite/server/build'
import { createBuilder } from 'vite-plus'
import { afterEach, describe, expect, it } from 'vite-plus/test'

const GLOBALS =
  '@layer reset, components;\n@layer reset { h1 { margin: 0 } }\n.global { color: red }\n'
const LAYOUT =
  "import './globals.css'\nexport default function Layout({ children }) { return children }\n"

let root = ''

afterEach(() => {
  if (root !== '') fs.rmSync(root, { recursive: true, force: true })
  root = ''
})

function write(file: string, content: string): string {
  const full = path.join(root, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
  return full
}

function readLinkedCss(manifest: unknown, kind: 'layouts' | 'routes'): string[] {
  if (!isRecord(manifest) || !Array.isArray(manifest[kind]))
    throw new TypeError(`routes.json has no ${kind}`)
  return manifest[kind]
    .filter(isRecord)
    .flatMap(entry => (Array.isArray(entry.css) ? entry.css.map(String) : []))
    .map(href => fs.readFileSync(path.join(root, 'dist/client', href), 'utf8').trim())
}

async function buildApp(files: Readonly<Record<string, string>>, plugins: readonly Plugin[] = []) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rari-layout-dedupe-')))
  write('package.json', '{"name":"app","type":"module"}')
  write(
    'dist/server/routes.json',
    JSON.stringify({
      routes: [{ path: '/', filePath: 'page.tsx' }],
      layouts: [{ path: '/', filePath: 'layout.tsx' }],
    }),
  )
  const components: string[] = []
  for (const [file, content] of Object.entries(files)) {
    const full = write(`src/app/${file}`, content)
    if (file === 'layout.tsx' || file === 'page.tsx') components.push(full)
  }

  const builder = new ServerComponentBuilder(root, { minify: true, alias: {} })
  builder.setViteBuilder(
    await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [rari({ projectRoot: root, proxy: false, router: false }), ...plugins],
    }),
  )
  for (const component of components) builder.addServerComponent(component)
  await builder.buildServerComponents()

  const read = () => {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.join(root, 'dist/server/routes.json'), 'utf8'),
    )
    return { layout: readLinkedCss(manifest, 'layouts'), page: readLinkedCss(manifest, 'routes') }
  }
  return { builder, read }
}

describe('layout css already in the client stylesheet', () => {
  it('is not served a second time', async () => {
    const { read } = await buildApp({
      'globals.css': GLOBALS,
      'layout.tsx': LAYOUT,
      'page.css': '.page { color: blue }',
      'page.tsx': "import './page.css'\nexport default function Page() { return null }\n",
    })

    expect(read().layout).toEqual([])
    expect(read().page).toEqual(['.page{color:#00f}'])
  })

  it('keeps its layer order when a page uses layers', async () => {
    const { read } = await buildApp({
      'globals.css': GLOBALS,
      'layout.tsx': LAYOUT,
      'page.css': '@layer components { h1 { margin: 9px } }',
      'page.tsx': "import './page.css'\nexport default function Page() { return null }\n",
    })

    expect(read().layout).toEqual(['@layer reset,components;'])
    expect(read().page.join('')).toContain('@layer components{')
  })

  it('keeps print layers out of the screen layer order', async () => {
    const { read } = await buildApp({
      'globals.css':
        '@media print { @layer a { h1 { margin: 0 } } }\n@layer b { h1 { margin: 1px } }',
      'layout.tsx': LAYOUT,
      'page.css': '@layer c, a;\n@layer c { h1 { margin: 9px } }',
      'page.tsx': "import './page.css'\nexport default function Page() { return null }\n",
    })

    expect(read().layout).toEqual(['@media print{@layer a;}@layer b;'])
  })

  it('builds layers with escaped commas in their names', async () => {
    const { read } = await buildApp({
      'globals.css': '@layer a\\,b { h1 { color: red } }',
      'layout.tsx': LAYOUT,
      'page.css': '@layer c { h1 { margin: 9px } }',
      'page.tsx': "import './page.css'\nexport default function Page() { return null }\n",
    })

    expect(read().layout).toEqual(['@layer a\\,b;'])
  })

  it('keeps a layer order that ends with the file when PostCSS handles the css', async () => {
    const usesPostcss: Plugin = {
      name: 'uses-postcss',
      config: () => ({ css: { transformer: 'postcss' } }),
    }
    const { read } = await buildApp(
      {
        'globals.css': '@layer a, b',
        'layout.tsx': LAYOUT,
        'page.css': '@layer b { h1 { margin: 9px } }',
        'page.tsx': "import './page.css'\nexport default function Page() { return null }\n",
      },
      [usesPostcss],
    )

    expect(read().layout.join('')).toMatch(/^@layer a, ?b;$/)
  })

  it('builds external layered imports with nested conditions', async () => {
    const { read } = await buildApp({
      'globals.css':
        '@import "https://x.test/a.css" layer(a) supports(selector(:is(:not(.x))));\n@import "https://x.test/b.css" layer(b) supports(font-family: "a;b");',
      'layout.tsx': LAYOUT,
      'page.css': '@layer b { h1 { margin: 9px } }',
      'page.tsx': "import './page.css'\nexport default function Page() { return null }\n",
    })

    const layout = read().layout.join('')
    expect(layout).toMatch(/@supports \(?selector\(:is\(:not\(\.x\)\)\)\)?\s*\{@layer a;\}/)
    expect(layout).toMatch(/@supports \(font-family: ?"?a;b"?\)\{@layer b;\}/)
  })

  it('keeps its layer order when a page uses an unnamed layer', async () => {
    const { read } = await buildApp({
      'globals.css': GLOBALS,
      'layout.tsx': LAYOUT,
      'page.css': '@layer { h1 { margin: 9px } }',
      'page.tsx': "import './page.css'\nexport default function Page() { return null }\n",
    })

    expect(read().layout).toEqual(['@layer reset,components;'])
  })

  it("keeps the layout's own css modules", async () => {
    const { read } = await buildApp({
      'globals.css': '.global { color: red }',
      'nav.module.css': '.nav { color: green }',
      'layout.tsx':
        "import './globals.css'\nimport styles from './nav.module.css'\nexport default function Layout({ children }) { return <nav className={styles.nav}>{children}</nav> }\n",
    })

    const layout = read().layout.join('')
    expect(layout).toMatch(/_nav\{color:green\}/)
    expect(layout).not.toContain('.global')
  })

  it('leaves a stylesheet for plugins that add rules to one', async () => {
    const appendsToExistingCss: Plugin = {
      name: 'appends-to-existing-css',
      generateBundle(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type === 'asset' && file.fileName.endsWith('.css'))
            file.source = `${String(file.source)}\n.generated{color:green}`
        }
      },
    }
    const { read } = await buildApp(
      { 'globals.css': '.global { color: red }', 'layout.tsx': LAYOUT },
      [appendsToExistingCss],
    )

    expect(read().layout).toEqual(['.generated{color:green}'])
  })

  it('follows edits to a page that starts using layers', async () => {
    const { builder, read } = await buildApp({
      'globals.css': GLOBALS,
      'layout.tsx': LAYOUT,
      'page.css': '.page { color: blue }',
      'page.tsx': "import './page.css'\nexport default function Page() { return null }\n",
    })
    expect(read().layout).toEqual([])

    write('src/app/page.css', '@layer components { h1 { margin: 9px } }')
    const result = await builder.rebuildComponent(path.join(root, 'src/app/page.tsx'))

    expect(result.success).toBe(true)
    expect(read().layout).toEqual(['@layer reset,components;'])
  })
})
