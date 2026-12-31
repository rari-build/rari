import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vite-plus/test'
import * as fontViteEntry from '../../../packages/font/src/vite/index'
import {
  createMovedFontImportGuard,
  FONT_MOVED_MESSAGE,
  loadFontPlugin,
  requireFontEntry,
} from '../../../packages/rari/src/vite/font'

const rariRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../packages/rari',
)

describe('@rari/font loading', () => {
  it('registers the font plugin when @rari/font is installed', () => {
    const plugin = loadFontPlugin(rariRoot, () => fontViteEntry)

    expect(plugin?.name).toBe('rari:font')
  })

  it('registers nothing when @rari/font is not installed', () => {
    const notInstalled = () => () => {
      throw Object.assign(new Error("Cannot find module '@rari/font/vite'"), {
        code: 'MODULE_NOT_FOUND',
      })
    }

    expect(requireFontEntry(['/app/package.json'], notInstalled)).toBeUndefined()
    expect(
      loadFontPlugin('/app', () => requireFontEntry(['/app/package.json'], notInstalled)),
    ).toBeNull()
  })

  it('treats a package that is present but broken as an error', () => {
    const emptyProject = fs.mkdtempSync(path.join(os.tmpdir(), 'rari-font-'))
    try {
      fs.mkdirSync(path.join(emptyProject, 'node_modules/@rari/font'), { recursive: true })
      fs.writeFileSync(
        path.join(emptyProject, 'node_modules/@rari/font/package.json'),
        JSON.stringify({ name: '@rari/font', exports: { './vite': './missing.mjs' } }),
      )
      expect(() => requireFontEntry([path.join(emptyProject, 'package.json')])).toThrow(
        /missing\.mjs/,
      )
    } finally {
      fs.rmSync(emptyProject, { recursive: true, force: true })
    }
  })

  it('points rari/font imports at the new package', () => {
    const { resolveId } = createMovedFontImportGuard()
    if (typeof resolveId !== 'object') throw new TypeError('guard has no resolveId hook')
    const context = {
      error(message: string): never {
        throw new Error(message)
      },
    }
    const resolve = (id: string): unknown => Reflect.apply(resolveId.handler, context, [id])

    expect(() => resolve('rari/font/local')).toThrow(FONT_MOVED_MESSAGE)
    expect(() => resolve('rari/font/google')).toThrow(FONT_MOVED_MESSAGE)
    expect(resolve('rari/image')).toBeNull()
  })

  it('keeps font code and capsize out of rari itself', () => {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.join(rariRoot, 'package.json'), 'utf8'),
    )
    const keysOf = (field: string): string[] => {
      const value: unknown =
        typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, field) : undefined
      return typeof value === 'object' && value !== null ? Object.keys(value) : []
    }
    expect(keysOf('dependencies').filter(name => name.includes('capsize'))).toEqual([])
    expect(keysOf('exports').filter(key => key.startsWith('./font'))).toEqual([])

    const sources = fs.readdirSync(path.join(rariRoot, 'src'), {
      recursive: true,
      encoding: 'utf8',
    })
    const importsCapsize = sources
      .filter(file => /\.(?:ts|tsx)$/.test(file))
      .filter(file =>
        fs.readFileSync(path.join(rariRoot, 'src', file), 'utf8').includes('@capsizecss'),
      )
    expect(importsCapsize).toEqual([])
  })
})
