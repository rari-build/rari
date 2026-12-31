import type { Plugin, Rolldown } from 'vite-plus'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { rari } from '@rari/vite'
import { createBuilder } from 'vite-plus'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

type CodeSplittingGroups = NonNullable<Rolldown.CodeSplittingOptions['groups']>

type Chunk = Readonly<
  Pick<Rolldown.OutputChunk, 'code' | 'fileName' | 'isEntry' | 'name'> & {
    imports: readonly string[]
    moduleIds: readonly string[]
  }
>

let root = ''

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rari-client-chunks-')))
  write('package.json', '{"name":"app","type":"module"}')
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function write(file: string, content: string): void {
  const full = path.join(root, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}

function install(name: string, text = `${name} code`): void {
  write(
    `node_modules/${name}/package.json`,
    JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.js' }),
  )
  write(
    `node_modules/${name}/index.js`,
    `globalThis.log('${text}')\nexport const value = '${name}'\n`,
  )
}

function writeClient(file: string, content: string): void {
  write(file, `'use client'\n${content}`)
}

async function buildClient(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  groups?: CodeSplittingGroups,
  latePlugin?: Plugin,
): Promise<Chunk[]> {
  const chunks: Chunk[] = []
  const entry: Plugin = {
    name: 'entry',
    enforce: 'post',
    config: () => ({
      environments: {
        client: {
          build: {
            minify: false,
            write: false,
            rolldownOptions: {
              input: { main: path.join(root, 'src/entry.ts') },
              ...(groups && { output: { codeSplitting: { groups } } }),
            },
          },
        },
      },
    }),
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) if (output.type === 'chunk') chunks.push(output)
    },
  }
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [rari({ projectRoot: root, proxy: false, router: false }), entry, latePlugin],
  })
  await builder.build(builder.environments.client)
  return chunks
}

const FRAMEWORK_IMPORTS =
  "import { createElement } from 'react'\nimport { value } from 'rari'\nglobalThis.log(createElement, value)\n"

function writeEntry(content: string): void {
  install('rari')
  writeClient('src/entry.ts', `${FRAMEWORK_IMPORTS}${content}`)
}

function loadedUpFront(chunks: readonly Chunk[]): string {
  const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
  const loaded = new Set(chunks.filter(chunk => chunk.isEntry).map(chunk => chunk.fileName))
  for (const file of loaded) for (const next of byName.get(file)?.imports ?? []) loaded.add(next)
  return [...loaded].map(file => byName.get(file)?.code ?? '').join('\n')
}

function chunkWith(chunks: readonly Chunk[], text: string): string | undefined {
  return chunks.find(chunk => chunk.code.includes(text))?.name
}

describe('npm packages in the browser build', () => {
  it.each(['chart-lib', 'react-big-widget', '@react/widget', 'scheduler-ui'])(
    'load %s only with the component that uses it',
    async name => {
      install(name)
      writeClient('src/chart.ts', `import { value } from '${name}'\nexport const chart = value\n`)
      writeEntry("globalThis.show = () => import('./chart')\n")

      const chunks = await buildClient()

      expect(chunkWith(chunks, `${name} code`)).toBeDefined()
      expect(loadedUpFront(chunks)).not.toContain(`${name} code`)
    },
  )

  it('share one copy between components that use the same package', async () => {
    install('chart-lib')
    writeClient('src/line.ts', "import { value } from 'chart-lib'\nexport const line = value\n")
    writeClient('src/bar.ts', "import { value } from 'chart-lib'\nexport const bar = value\n")
    writeEntry("globalThis.line = () => import('./line')\nglobalThis.bar = () => import('./bar')\n")

    const chunks = await buildClient()

    expect(chunks.filter(chunk => chunk.code.includes('chart-lib code'))).toHaveLength(1)
    expect(loadedUpFront(chunks)).not.toContain('chart-lib code')
  })

  it('keep rari apart from the code of the app', async () => {
    writeEntry("globalThis.log('app code')\n")

    const chunks = await buildClient()

    expect(chunkWith(chunks, 'rari code')).toBe('rari')
    expect(chunkWith(chunks, 'app code')).toBe('main')
  })

  it('keep React apart from rari', async () => {
    writeEntry('')
    write('node_modules/rari/index.js', "export { createElement as value } from 'react'\n")

    const chunks = await buildClient()

    const withReact = chunks.filter(chunk => chunk.moduleIds.some(id => id.includes('/react/cjs/')))
    expect(withReact.map(chunk => chunk.name)).toEqual(['react'])
  })

  it('leave packages to the groups an app configures', async () => {
    install('chart-lib')
    writeClient(
      'src/entry.ts',
      "import { value } from 'chart-lib'\nglobalThis.log('app code', value)\n",
    )

    const chunks = await buildClient([{ name: 'charts', test: /chart-lib/ }])

    expect(chunkWith(chunks, 'chart-lib code')).toBe('charts')
  })

  const LATE_GROUP = { name: 'custom-react', test: /node_modules\/react\//, priority: -10 }

  it.each<[string, Plugin['config']]>([
    [
      'appends to the list',
      config => {
        const output = config.build?.rolldownOptions?.output
        if (output == null || Array.isArray(output) || typeof output.codeSplitting !== 'object')
          throw new Error('no code splitting to change')
        output.codeSplitting.groups?.push(LATE_GROUP)
      },
    ],
    [
      'returns its own list',
      () => ({
        build: { rolldownOptions: { output: { codeSplitting: { groups: [LATE_GROUP] } } } },
      }),
    ],
  ])('leave packages to the groups of a later plugin that %s', async (_how, config) => {
    writeEntry('')

    const chunks = await buildClient(undefined, { name: 'late', enforce: 'post', config })

    const withReact = chunks.filter(chunk => chunk.moduleIds.some(id => id.includes('/react/cjs/')))
    expect(withReact.map(chunk => chunk.name)).toEqual(['custom-react'])
  })
})
