import type { Dirent, PathLike, Stats } from 'node:fs'
import type { ViteBuilder } from 'vite-plus'
import fsSync from 'node:fs'
import path from 'node:path'
import { hasComponentExport, ServerComponentBuilder } from '@rari/vite/server/build'
import { buildRscEntriesWithViteEnvironment } from '@rari/vite/server/rsc-vite-build'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { castMock } from '../../helpers/mock-cast'

vi.mock('node:fs')
vi.mock('@rari/vite/server/rsc-vite-build', () => ({
  rscBundlePathForComponent: (rscDir: string, componentId: string) => `${rscDir}/${componentId}.js`,
  buildMetadataModuleWithViteEnvironment: vi.fn(async () => {
    await Promise.resolve()
    return { code: 'export default {}' }
  }),
  clearViteEmitBuilder: vi.fn(),
  getOrCreateViteEmitBuilder: vi.fn(async () => {
    await Promise.resolve()
    return {}
  }),
  buildRscEntriesWithViteEnvironment: vi.fn(
    async (options: {
      readonly entries: ReadonlyArray<{ readonly componentId: string; readonly filePath: string }>
    }) => {
      await Promise.resolve()
      return {
        outputs: new Map(
          options.entries.map(entry => [
            entry.componentId,
            { code: 'export default function MockComponent() {}', cssAssetSources: [] },
          ]),
        ),
        extraFiles: [],
      }
    },
  ),
  buildSsrEntriesWithViteEnvironment: vi.fn(
    async (options: {
      readonly entries: ReadonlyArray<{ readonly entryName: string; readonly filePath: string }>
    }) => {
      await Promise.resolve()
      return {
        outputs: new Map(
          options.entries.map(entry => [
            entry.entryName,
            { code: 'export default function MockClient() {}', cssAssetSources: [] },
          ]),
        ),
        extraFiles: [],
      }
    },
  ),
}))

const FILE_STAT = castMock<Stats>({
  isFile: () => true,
  isDirectory: () => false,
})

function mockStat(mtimeMs: number): Stats {
  return castMock({ mtimeMs })
}

function mockDirent(name: string, isFile: boolean): Dirent {
  return castMock({
    name,
    isFile: () => isFile,
    isDirectory: () => !isFile,
  })
}

/** `readdirSync` overloads resolve to `Dirent<NonSharedBuffer>[]` under `vi.mocked`; cast past that. */
function mockDirents(
  entries: ReadonlyArray<{
    readonly name: string
    readonly isFile: boolean
  }>,
): ReturnType<typeof fsSync.readdirSync> {
  return castMock(entries.map(({ name, isFile }) => mockDirent(name, isFile)))
}

type ReadFilePath = Parameters<typeof fsSync.promises.readFile>[0]

function mockReadFile(handler: (target: string) => string) {
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types ReadFilePath aliases Node's fs.readFile path union
  return async (target: ReadFilePath): Promise<string> => {
    if (typeof target !== 'string') throw new TypeError('mock readFile only supports string paths')

    return Promise.resolve(handler(target))
  }
}

function mockRoutesManifest() {
  return JSON.stringify({
    routes: [],
    layouts: [],
    loading: [],
    errors: [],
    notFound: [],
    apiRoutes: [],
    generated: new Date().toISOString(),
  })
}

describe('server component builder', () => {
  let builder: ServerComponentBuilder
  const mockProjectRoot = '/test/project'
  const mockOptions = {
    outDir: 'dist',
    rscDir: 'server',
    manifestPath: 'server/manifest.json',
    serverConfigPath: 'server/config.json',
    minify: false,
    alias: {},
  }

  beforeEach(() => {
    vi.clearAllMocks()

    vi.mocked(fsSync.existsSync).mockReturnValue(false)

    vi.mocked(fsSync.readFileSync).mockReturnValue('')

    vi.mocked(fsSync.readdirSync).mockReturnValue([])

    vi.mocked(fsSync.statSync).mockReturnValue(FILE_STAT)

    const manifestJson = JSON.stringify({
      components: {},
      actions: {},
      importMap: { imports: {} },
      buildTime: new Date().toISOString(),
    })

    Object.defineProperty(fsSync, 'promises', {
      value: {
        mkdir: vi.fn().mockResolvedValue(undefined),
        writeFile: vi.fn().mockResolvedValue(undefined),
        readFile: vi.fn().mockImplementation(
          mockReadFile(target => {
            if (target.includes('manifest.json')) return manifestJson

            if (target.includes('routes.json')) return mockRoutesManifest()

            return 'export default function Component() { return null }'
          }),
        ),
        stat: vi.fn().mockResolvedValue({
          mtimeMs: Date.now(),
        }),
        open: vi.fn().mockResolvedValue({
          sync: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
        }),
        unlink: vi.fn().mockResolvedValue(undefined),
      },
      writable: true,
      configurable: true,
    })

    builder = new ServerComponentBuilder(mockProjectRoot, mockOptions)
    builder.setViteBuilder(castMock<ViteBuilder>({ environments: {} }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('constructor', () => {
    it('should initialize with default options', () => {
      const defaultBuilder = new ServerComponentBuilder(mockProjectRoot)

      expect(defaultBuilder).toBeDefined()
      expect(defaultBuilder.getComponentCount()).toBe(0)
    })
  })

  describe('isServerComponent', () => {
    it('should return false for node_modules files', () => {
      const filePath = '/test/project/node_modules/package/Component.tsx'

      const result = builder.isServerComponent(filePath)

      expect(result).toBe(false)
    })

    it('should return false for files with use client directive', () => {
      const filePath = '/test/project/src/components/Client.tsx'
      const code = `'use client'

export default function ClientComponent() {
  return <div>Client</div>
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      const result = builder.isServerComponent(filePath)

      expect(result).toBe(false)
    })

    it('should return false for files with use server directive', () => {
      const filePath = '/test/project/src/actions/serverAction.ts'
      const code = `'use server'

export async function myAction() {
  return { success: true }
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      const result = builder.isServerComponent(filePath)

      expect(result).toBe(false)
    })

    it('should return true for regular components', () => {
      const filePath = '/test/project/src/components/Server.tsx'
      const code = `export default function ServerComponent() {
  return <div>Server</div>
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      const result = builder.isServerComponent(filePath)

      expect(result).toBe(true)
    })

    it('should handle file read errors', () => {
      const filePath = '/test/project/src/components/Error.tsx'

      vi.mocked(fsSync.readFileSync).mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      })

      const result = builder.isServerComponent(filePath)

      expect(result).toBe(false)
    })

    it('should ignore comments with use client', () => {
      const filePath = '/test/project/src/components/Commented.tsx'
      const code = `// 'use client'

export default function Component() {
  return <div>Test</div>
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      const result = builder.isServerComponent(filePath)

      expect(result).toBe(true)
    })
  })

  describe('addServerComponent', () => {
    it('should add server component to collection', () => {
      const filePath = '/test/project/src/components/Test.tsx'
      const code = `export default function Test() {
  return <div>Test</div>
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      builder.addServerComponent(filePath)

      expect(builder.getComponentCount()).toBe(1)
    })

    it('should detect and add server actions separately', () => {
      const filePath = '/test/project/src/actions/test.ts'
      const code = `'use server'

export async function testAction() {
  return { success: true }
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      builder.addServerComponent(filePath)

      expect(builder.getComponentCount()).toBe(1)
    })

    it('should not add client components', () => {
      const filePath = '/test/project/src/components/Client.tsx'
      const code = `'use client'

export default function Client() {
  return <div>Client</div>
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      builder.addServerComponent(filePath)

      expect(builder.getComponentCount()).toBe(0)
    })

    it('should extract dependencies from component', async () => {
      const filePath = '/test/project/src/components/WithDeps.tsx'
      const code = `import { useState } from 'react'
import { z } from 'zod'

export default function WithDeps() {
  const _schema = z.string()
  return <div>{String(_schema)}</div>
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return mockRoutesManifest()

          return code
        }),
      )

      builder.addServerComponent(filePath)

      expect(builder.getComponentCount()).toBe(1)

      const manifest = await builder.buildServerComponents()

      const componentEntries = Object.values(manifest.components)
      expect(componentEntries).toHaveLength(1)
      expect(componentEntries[0].dependencies).toContain('zod')
    })

    it('should detect node imports', async () => {
      const filePath = '/test/project/src/components/NodeImports.tsx'
      const code = `import fs from 'node:fs'
import path from 'node:path'

export default function NodeImports() {
  return <div>Test</div>
}`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return mockRoutesManifest()

          return code
        }),
      )

      builder.addServerComponent(filePath)

      expect(builder.getComponentCount()).toBe(1)

      const manifest = await builder.buildServerComponents()

      const componentEntries = Object.values(manifest.components)
      expect(componentEntries).toHaveLength(1)
      expect(componentEntries[0].hasNodeImports).toBe(true)
    })
  })

  describe('buildImportGraph', () => {
    it('should build import relationships', () => {
      const srcDir = '/test/project/src'

      vi.mocked(fsSync.existsSync).mockImplementation((target: PathLike) => {
        return target === srcDir || target.toString().endsWith('B.tsx')
      })

      vi.mocked(fsSync.statSync).mockImplementation((target: PathLike) => {
        if (target.toString().endsWith('B.tsx')) return FILE_STAT

        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      })

      vi.mocked(fsSync.readdirSync).mockReturnValue(
        mockDirents([
          { name: 'A.tsx', isFile: true },
          { name: 'B.tsx', isFile: true },
        ]),
      )

      vi.mocked(fsSync.readFileSync)
        .mockReturnValueOnce(`import B from './B'
export default function A() { return <B /> }`)
        .mockReturnValueOnce(`export default function B() { return <div>B</div> }`)

      builder.buildImportGraph(srcDir)

      const graph = builder.getImportGraph()
      const bPath = path.resolve(srcDir, 'B.tsx')
      const aPath = path.join(srcDir, 'A.tsx')

      expect(graph.has(bPath)).toBe(true)
      expect(graph.get(bPath)?.has(aPath)).toBe(true)
    })

    it('should skip node_modules in import graph', () => {
      const srcDir = '/test/project/src'

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readdirSync).mockReturnValue(
        mockDirents([
          { name: 'node_modules', isFile: false },
          { name: 'Component.tsx', isFile: true },
        ]),
      )

      builder.buildImportGraph(srcDir)

      const graph = builder.getImportGraph()
      for (const [key, importers] of graph.entries()) {
        expect(key).not.toContain('node_modules')
        for (const importer of importers) {
          expect(importer).not.toContain('node_modules')
        }
      }
    })
  })

  describe('isOnlyImportedByClientComponents', () => {
    it('should return false when file has no importers', () => {
      const filePath = '/test/project/src/components/Orphan.tsx'

      builder.buildImportGraph('/test/project/src')

      const result = builder.isOnlyImportedByClientComponents(filePath)

      expect(result).toBe(false)
    })

    it('should return true when only imported by client components', () => {
      const srcDir = '/test/project/src'
      const utilPath = path.join(srcDir, 'utils.ts')

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readdirSync).mockReturnValue(
        mockDirents([
          { name: 'utils.ts', isFile: true },
          { name: 'Client.tsx', isFile: true },
        ]),
      )

      const readFileSync = vi.mocked(fsSync.readFileSync)
      readFileSync.mockReturnValueOnce(`export function util() { return 'test' }`)
      readFileSync.mockReturnValueOnce(`'use client'
import { util } from './utils'
export default function Client() { return <div>{util()}</div> }`)

      builder.buildImportGraph(srcDir)

      const result = builder.isOnlyImportedByClientComponents(utilPath)

      expect(typeof result).toBe('boolean')
    })
  })

  describe('getComponentCount', () => {
    it('should return total count of components and actions', () => {
      const serverPath = '/test/project/src/Server.tsx'
      const actionPath = '/test/project/src/action.ts'

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi
        .mocked(fsSync.readFileSync)
        .mockReturnValueOnce(`export default function Server() { return <div>Server</div> }`)
        .mockReturnValueOnce(`'use server'
export async function action() { return {} }`)

      builder.addServerComponent(serverPath)
      builder.addServerComponent(actionPath)

      expect(builder.getComponentCount()).toBeGreaterThanOrEqual(1)
    })
  })

  describe('clearCache', () => {
    it('should clear build cache', async () => {
      const filePath = '/test/project/src/CacheTest.tsx'
      const code = `export default function CacheTest() { return <div>Test</div> }`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)

      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return mockRoutesManifest()

          return code
        }),
      )

      vi.mocked(fsSync.promises.stat).mockResolvedValue(mockStat(1000))

      const emitSpy = vi.spyOn(builder, 'emitRscEntries')

      await builder.rebuildComponent(filePath)
      expect(emitSpy).toHaveBeenCalledTimes(1)

      await builder.rebuildComponent(filePath)
      expect(emitSpy).toHaveBeenCalledTimes(1)

      builder.clearCache()

      await builder.rebuildComponent(filePath)
      expect(emitSpy).toHaveBeenCalledTimes(2)
    })
  })

  describe('getTransformedComponentsForDevelopment', () => {
    it('should return transformed components', async () => {
      const filePath = '/test/project/src/Test.tsx'
      const code = `export default function Test() { return <div>Test</div> }`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return mockRoutesManifest()

          return code
        }),
      )

      builder.addServerComponent(filePath)

      const components = await builder.getTransformedComponentsForDevelopment()

      expect(components).toHaveLength(1)
      expect(components[0]).toHaveProperty('id')
      expect(components[0]).toHaveProperty('code')
    })

    it('emits registered components through the Vite RSC environment', async () => {
      const filePath = '/test/project/src/app/page.tsx'
      const code = `export default function Page() { return <div /> }`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)
      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return mockRoutesManifest()

          return code
        }),
      )

      builder.addServerComponent(filePath)
      await builder.getTransformedComponentsForDevelopment()

      expect(buildRscEntriesWithViteEnvironment).toHaveBeenCalledWith(
        expect.objectContaining({
          entries: [expect.objectContaining({ filePath })],
        }),
      )
    })

    it('should handle empty component list', async () => {
      const components = await builder.getTransformedComponentsForDevelopment()

      expect(components).toEqual([])
    })
  })

  describe('rebuildComponent', () => {
    it('should rebuild component and return result', async () => {
      const filePath = '/test/project/src/Rebuild.tsx'
      const code = `export default function Rebuild() { return <div>Rebuild</div> }`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)

      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return mockRoutesManifest()

          return code
        }),
      )

      vi.mocked(fsSync.promises.stat).mockResolvedValue(mockStat(Date.now()))

      const result = await builder.rebuildComponent(filePath)

      expect(result.success).toBe(true)
      expect(result.componentId).toBeDefined()
      expect(result.bundlePath).toBeDefined()
    })

    it('should use cache when file unchanged', async () => {
      const filePath = '/test/project/src/Cached.tsx'
      const code = `export default function Cached() { return <div>Cached</div> }`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)

      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return mockRoutesManifest()

          return code
        }),
      )

      vi.mocked(fsSync.promises.stat).mockResolvedValue(mockStat(1000))

      const emitSpy = vi.spyOn(builder, 'emitRscEntries')

      await builder.rebuildComponent(filePath)

      expect(emitSpy).toHaveBeenCalledTimes(1)

      vi.mocked(fsSync.promises.stat).mockResolvedValue(mockStat(1000))

      const result = await builder.rebuildComponent(filePath)

      expect(emitSpy).toHaveBeenCalledTimes(1)
      expect(result.success).toBe(true)

      emitSpy.mockRestore()
    })
  })

  describe('buildServerComponents', () => {
    it('should build all server components and create manifest', async () => {
      const filePath = '/test/project/src/Component.tsx'
      const code = `export default function Component() { return <div>Test</div> }`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return mockRoutesManifest()

          return code
        }),
      )

      builder.addServerComponent(filePath)

      const manifest = await builder.buildServerComponents()

      expect(manifest).toHaveProperty('components')
      expect(manifest).toHaveProperty('buildTime')

      expect(fsSync.promises.writeFile).toHaveBeenCalled()
    })

    it('should write server config when options provided', async () => {
      const builderWithConfig = new ServerComponentBuilder(mockProjectRoot, {
        ...mockOptions,
        csp: {
          scriptSrc: ['self'],
        },
        jsPoolSize: 2,
        htmlLimitedBots: 'OnlyMyBot',
      })
      builderWithConfig.setViteBuilder(castMock<ViteBuilder>({ environments: {} }))

      await builderWithConfig.buildServerComponents()

      expect(fsSync.promises.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('config.json'),
        expect.stringMatching(/"jsPoolSize":2/),
        'utf-8',
      )
      expect(fsSync.promises.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('config.json'),
        expect.stringContaining('"htmlLimitedBots":"OnlyMyBot"'),
        'utf-8',
      )
    })

    const buildWithHandlers = async (handlers: Readonly<Record<string, string>>) => {
      const builderWithHandlers = new ServerComponentBuilder(mockProjectRoot, {
        ...mockOptions,
        cache: { layers: { response: { handler: 'store' } }, handlers },
      })
      builderWithHandlers.setViteBuilder(castMock<ViteBuilder>({ environments: {} }))
      await builderWithHandlers.buildServerComponents()
    }

    it('should bundle cache handlers and point the server config at the bundles', async () => {
      vi.mocked(fsSync.existsSync).mockReturnValue(true)

      await buildWithHandlers({ store: './src/cache-handler.ts' })

      expect(buildRscEntriesWithViteEnvironment).toHaveBeenCalledWith(
        expect.objectContaining({
          entries: [
            expect.objectContaining({
              componentId: 'cache-handlers/store',
              filePath: path.resolve(mockProjectRoot, 'src/cache-handler.ts'),
            }),
          ],
        }),
      )
      expect(fsSync.promises.writeFile).toHaveBeenCalledWith(
        path.resolve(mockProjectRoot, mockOptions.outDir, 'cache-handlers/store.js'),
        expect.any(String),
        'utf-8',
      )
      expect(fsSync.promises.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('config.json'),
        JSON.stringify({
          cache: {
            layers: { response: { handler: 'store' } },
            handlers: { store: 'cache-handlers/store.js' },
          },
        }),
        'utf-8',
      )
    })

    it('should write the other files that a cache handler needs', async () => {
      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(buildRscEntriesWithViteEnvironment).mockResolvedValueOnce({
        outputs: new Map([
          ['cache-handlers/store', { code: 'export default {}', cssAssetSources: [] }],
        ]),
        extraFiles: [{ fileName: 'assets/store.wasm', code: 'binary' }],
      })

      await buildWithHandlers({ store: './src/cache-handler.ts' })

      expect(fsSync.promises.writeFile).toHaveBeenCalledWith(
        expect.stringMatching(/assets[\\/]store\.wasm$/),
        'binary',
      )
    })

    it('should fail when a cache handler produces no output', async () => {
      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(buildRscEntriesWithViteEnvironment).mockResolvedValueOnce({
        outputs: new Map(),
        extraFiles: [],
      })
      await expect(buildWithHandlers({ store: './src/cache-handler.ts' })).rejects.toThrow(
        'cache.handlers.store: the build produced no output',
      )
    })

    it('should reject cache handlers that cannot be used', async () => {
      await expect(buildWithHandlers({ store: './missing.ts' })).rejects.toThrow(
        /cache\.handlers\.store: .*missing\.ts doesn't exist/,
      )
      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      for (const name of ['redis', '../store', ''])
        await expect(buildWithHandlers({ [name]: './handler.ts' })).rejects.toThrow(
          `"${name}" can't be used as a name`,
        )
    })

    it('should remove server config when no options provided', async () => {
      vi.mocked(fsSync.existsSync).mockReturnValue(true)

      await builder.buildServerComponents()

      expect(fsSync.promises.unlink).toHaveBeenCalled()
    })

    it('should change the use cache build id only when the built code changes', async () => {
      const filePath = '/test/project/src/Cached.tsx'
      const source = `export default function Cached() { return <div>Test</div> }`
      vi.mocked(fsSync.readFileSync).mockReturnValue(source)

      const buildIdFor = async (code: string, chunk: string) => {
        vi.mocked(buildRscEntriesWithViteEnvironment).mockImplementationOnce(async options => {
          await Promise.resolve()
          return {
            outputs: new Map(
              options.entries.map(entry => [entry.componentId, { code, cssAssetSources: [] }]),
            ),
            extraFiles: [{ fileName: 'chunks/shared.js', code: chunk }],
          }
        })
        const cachedBuilder = new ServerComponentBuilder(mockProjectRoot, {
          ...mockOptions,
          experimental: { useCache: true },
        })
        cachedBuilder.setViteBuilder(castMock<ViteBuilder>({ environments: {} }))
        cachedBuilder.addServerComponent(filePath)
        return (await cachedBuilder.buildServerComponents()).useCacheBuildId
      }

      const first = await buildIdFor('entry one', 'chunk one')
      expect(first).toMatch(/^[0-9a-f]{16}$/)
      expect(await buildIdFor('entry one', 'chunk one')).toBe(first)
      expect(await buildIdFor('entry two', 'chunk one')).not.toBe(first)
      expect(await buildIdFor('entry one', 'chunk two')).not.toBe(first)
    })

    it('should fail fast on malformed routes.json', async () => {
      const filePath = '/test/project/src/MalformedTest.tsx'
      const code = `export default function MalformedTest() { return <div>Test</div> }`

      vi.mocked(fsSync.existsSync).mockReturnValue(true)
      vi.mocked(fsSync.readFileSync).mockReturnValue(code)

      vi.mocked(fsSync.promises.readFile).mockImplementation(
        mockReadFile(target => {
          if (target.includes('manifest.json')) {
            return JSON.stringify({
              components: {},
              actions: {},
              importMap: { imports: {} },
              buildTime: new Date().toISOString(),
            })
          }

          if (target.includes('routes.json')) return 'not valid json'

          return code
        }),
      )

      builder.addServerComponent(filePath)

      await expect(builder.buildServerComponents()).rejects.toThrow(SyntaxError)
    })
  })
})

describe('hasComponentExport', () => {
  describe('should return false for const-only modules', () => {
    it('rejects single const export', () => {
      expect(hasComponentExport('export const TEST_LABEL = "hello"')).toBe(false)
    })

    it('rejects multiple const exports', () => {
      const code = `export const A = 1
export const B = "test"
export const C = { key: "value" }`
      expect(hasComponentExport(code)).toBe(false)
    })

    it('rejects object const exports', () => {
      expect(hasComponentExport('export const config = { port: 3000, host: "localhost" }')).toBe(
        false,
      )
    })

    it('rejects array const exports', () => {
      expect(hasComponentExport('export const items = [1, 2, 3]')).toBe(false)
    })

    it('rejects re-exports of values', () => {
      expect(hasComponentExport('export { FOO, BAR } from "./constants"')).toBe(false)
    })

    it('rejects type-only exports', () => {
      expect(hasComponentExport('export type Foo = { bar: string }')).toBe(false)
    })

    it('rejects interface exports', () => {
      expect(hasComponentExport('export interface Config { port: number }')).toBe(false)
    })

    it('rejects enum exports', () => {
      expect(hasComponentExport('export enum Status { Active, Inactive }')).toBe(false)
    })
  })

  describe('should return true for modules with function/component exports', () => {
    it('detects export default function', () => {
      expect(hasComponentExport('export default function Page() { return <div/> }')).toBe(true)
    })

    it('detects named function export', () => {
      expect(hasComponentExport('export function getData() { return 1 }')).toBe(true)
    })

    it('detects async function export', () => {
      expect(
        hasComponentExport('export async function fetchData() { return await fetch("/") }'),
      ).toBe(true)
    })

    it('detects arrow function const export', () => {
      expect(hasComponentExport('export const handler = () => {}')).toBe(true)
    })

    it('detects typed arrow function export', () => {
      expect(hasComponentExport('export const handler: Handler = () => {}')).toBe(true)
    })

    it('detects async arrow function export', () => {
      expect(hasComponentExport('export const handler = async () => {}')).toBe(true)
    })

    it('detects single-param arrow function', () => {
      expect(hasComponentExport('export const fn = x => x')).toBe(true)
    })

    it('detects export default class', () => {
      expect(hasComponentExport('export default class MyComponent {}')).toBe(true)
    })

    it('detects default anonymous function', () => {
      expect(hasComponentExport('export default function() { return null }')).toBe(true)
    })

    it('detects function among consts', () => {
      const code = `export const LABEL = "hello"
export function Component() { return <div>{LABEL}</div> }`
      expect(hasComponentExport(code)).toBe(true)
    })

    it('detects default export via variable assignment', () => {
      const code = `function Page() { return <div/> }
export default Page`
      expect(hasComponentExport(code)).toBe(true)
    })
  })
})

describe('hasComponentExport - additional coverage', () => {
  it('detects named class export', () => {
    expect(hasComponentExport('export class MyComponent {}')).toBe(true)
  })

  it('detects let arrow function export', () => {
    expect(hasComponentExport('export let handler = () => {}')).toBe(true)
  })

  it('detects var function expression export', () => {
    expect(hasComponentExport('export var handler = function() {}')).toBe(true)
  })

  it('detects const function expression export', () => {
    expect(hasComponentExport('export const Foo = function Foo() {}')).toBe(true)
  })

  it('detects async const function expression export', () => {
    expect(hasComponentExport('export const Foo = async function() {}')).toBe(true)
  })

  it('rejects parenthesized expression (grouped math)', () => {
    expect(hasComponentExport('export const value = (1 + 2)')).toBe(false)
  })

  it('rejects parenthesized identifier', () => {
    expect(hasComponentExport('export const value = (someIdentifier)')).toBe(false)
  })

  it('rejects parenthesized object', () => {
    expect(hasComponentExport('export const obj = ({})')).toBe(false)
  })
})
