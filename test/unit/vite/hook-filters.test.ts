import type { Plugin } from 'vite-plus'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMovedFontImportGuard, FONT_MOVED_MESSAGE } from '@rari/vite/font'
import { createStaticImagePlugin, isStaticImageModuleId } from '@rari/vite/image/static-import'
import { createReactCompilerPlugin, matchesCompilerId } from '@rari/vite/transform/react-compiler'
import { build } from 'vite-plus'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import { createFontPlugin } from '../../../packages/font/src/vite/plugin'

let dir = ''

afterEach(() => {
  if (dir !== '') fs.rmSync(dir, { recursive: true, force: true })
  dir = ''
})

async function idsReaching(
  createPlugin: () => Plugin,
  hookName: 'resolveId' | 'transform',
  ids: readonly string[],
): Promise<Set<string>> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rari-hook-filters-'))
  const reached = new Set<string>()
  const plugin = createPlugin()
  const hook = plugin[hookName]
  if (typeof hook !== 'object') throw new TypeError(`${hookName} has no filter`)

  const entry = path.join(dir, 'entry.js')
  fs.writeFileSync(entry, ids.map(id => `import ${JSON.stringify(id)}`).join('\n'))

  await build({
    root: dir,
    configFile: false,
    logLevel: 'silent',
    oxc: false,
    plugins: [
      {
        name: 'record',
        enforce: 'pre',
        [hookName]: {
          filter: hook.filter,
          handler: (...args: readonly string[]) => {
            reached.add(hookName === 'resolveId' ? args[0] : args[1])
          },
        },
      },
      {
        name: 'stub',
        enforce: 'pre',
        resolveId: id => (ids.includes(id) ? id : null),
        load: id => (ids.includes(id) ? { code: '', moduleType: 'js' } : null),
      },
    ],
    build: { write: false, rolldownOptions: { input: entry } },
  })
  return reached
}

describe('plugin hook filters', () => {
  it('sends every file the React Compiler handles to its hook', async () => {
    const ids = [
      '/app/a.tsx',
      '/app/b.jsx',
      '/app/c.ts',
      '/app/d.mjs',
      '/app/e.cts',
      '/app/f.tsx?v=1',
      '/app/g.tsx?from=/dist/x',
      '/app/h.tsx?from=/node_modules/x',
      '/app/dist/i.tsx',
      '/app/node_modules/pkg/j.jsx',
      '/app/k.css.js',
      '/app/l.txt',
    ]
    const reached = await idsReaching(() => createReactCompilerPlugin(true), 'transform', ids)

    expect(ids.filter(id => matchesCompilerId(id) && !reached.has(id))).toEqual([])
    expect(reached).not.toContain('/app/node_modules/pkg/j.jsx')
    expect(reached).not.toContain('/app/dist/i.tsx')
    expect(reached).not.toContain('/app/l.txt')
  })

  it('sends every static image import to its hook', async () => {
    const ids = ['/a.png', '/b.JPG', '/c.jpeg?v=1', '/d.webp', '/e.avif', '/f.gif', '/g.js']
    const reached = await idsReaching(createStaticImagePlugin, 'resolveId', ids)

    expect(ids.filter(id => isStaticImageModuleId(id) && !reached.has(id))).toEqual([])
    expect(reached).not.toContain('/g.js')
  })

  it('sends every moved font import to its hook', async () => {
    const ids = ['rari/font', 'rari/font/local', 'rari/fonts', 'rari/image']
    const reached = await idsReaching(createMovedFontImportGuard, 'resolveId', ids)

    expect(ids.filter(id => reached.has(id))).toEqual(['rari/font', 'rari/font/local'])
  })

  it('still stops a build that imports rari/font', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rari-hook-filters-'))
    const entry = path.join(dir, 'entry.js')
    fs.writeFileSync(entry, "import 'rari/font/local'")

    await expect(
      build({
        root: dir,
        configFile: false,
        logLevel: 'silent',
        plugins: [createMovedFontImportGuard()],
        build: { write: false, rolldownOptions: { input: entry } },
      }),
    ).rejects.toThrow(FONT_MOVED_MESSAGE)
  })

  it('still bundles local fonts', async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rari-hook-filters-')))
    fs.writeFileSync(path.join(dir, 'sans.woff2'), 'font')
    const entry = path.join(dir, 'entry.js')
    fs.writeFileSync(
      entry,
      "import localFont from '@rari/font/local'\nexport const sans = localFont({ src: './sans.woff2', variable: '--sans', adjustFontFallback: false })",
    )
    const tags: string[] = []

    const result = await build({
      root: dir,
      configFile: false,
      logLevel: 'silent',
      plugins: [createFontPlugin({ addClientHeadExtraTag: tag => void tags.push(tag) })],
      build: { write: false, rolldownOptions: { input: entry, preserveEntrySignatures: 'strict' } },
    })
    const files = [result].flat().flatMap(item => ('output' in item ? item.output : []))

    expect(files.some(file => file.fileName.endsWith('.woff2'))).toBe(true)
    expect(files.some(file => file.fileName.endsWith('.css'))).toBe(true)
    expect(tags).toHaveLength(1)
  })
})
