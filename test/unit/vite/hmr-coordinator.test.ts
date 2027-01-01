// oxlint-disable typescript/no-unsafe-assignment
import type { ModuleAnalysis } from '@rari/vite/analysis/directives'
import type { ComponentRebuildResult } from '@rari/vite/server/build'
import type { ModuleNode, ViteDevServer } from 'vite-plus'
import fs from 'node:fs'
import { isRecord } from '@rari/shared/utils/type-guards'
import { analyzeModuleSource } from '@rari/vite/analysis/directives'
import { HMRCoordinator } from '@rari/vite/hmr/coordinator'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { castMock } from '../../helpers/mock-cast'

vi.mock('node:fs')
vi.mock('@rari/shared/http', () => ({
  throwIfNotOk: vi.fn(),
}))

interface MockServerComponentBuilder {
  rebuildComponent: (filePath: string) => Promise<ComponentRebuildResult>
  getImportGraph: () => ReadonlyMap<string, ReadonlySet<string>>
  invalidateBuildCacheFor: (filePath: string) => void
  getModuleAnalysis: (filePath: string, source?: string) => ModuleAnalysis
  getProjectRoot: () => string
  updateClientComponentList: (filePath: string) => string[]
  rebuildSSRClientComponents: () => Promise<boolean>
}

interface MockFetchResponse {
  ok: boolean
  status?: number
  json: () => Promise<unknown>
  text: () => Promise<string>
}

interface HmrErrorEventPayload {
  event: string
  data: { count: number }
}

function isHmrErrorEventPayload(value: unknown): value is HmrErrorEventPayload {
  return (
    typeof value === 'object' &&
    value !== null &&
    'event' in value &&
    typeof value.event === 'string' &&
    'data' in value &&
    typeof value.data === 'object' &&
    value.data !== null &&
    'count' in value.data &&
    typeof value.data.count === 'number'
  )
}

describe('hmr coordinator', () => {
  const TEST_DEBOUNCE_MS = 300
  const REQUEST_HEADERS = { 'Content-Type': 'application/json', 'x-rari-dev-token': 'token' }
  const TEST_PORT = Number(
    process.env.PORT != null && process.env.PORT !== '' ? process.env.PORT : 3000,
  )

  let coordinator: HMRCoordinator
  let mockBuilder: MockServerComponentBuilder
  let mockServer: ViteDevServer
  // Kept as standalone typed mocks (rather than read back off `mockServer`) so
  // assertions never take an unbound reference to a `ViteDevServer` method.
  let getModuleByIdMock: ReturnType<typeof vi.fn<(id: string) => ModuleNode | undefined>>
  let invalidateModuleMock: ReturnType<typeof vi.fn<(mod: ModuleNode) => void>>
  let hotSendMock: ReturnType<typeof vi.fn<(event: string, payload?: unknown) => void>>
  let wsSendMock: ReturnType<typeof vi.fn<(payload: unknown) => void>>
  let mockFetch: ReturnType<
    typeof vi.fn<(...args: readonly unknown[]) => Promise<MockFetchResponse>>
  >
  let originalFetch: typeof globalThis.fetch

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()

    mockBuilder = {
      rebuildComponent: vi.fn(),
      getImportGraph: vi.fn(() => new Map<string, Set<string>>()),
      invalidateBuildCacheFor: vi.fn<(filePath: string) => void>(),
      getModuleAnalysis: vi.fn((filePath: string, source?: string) => {
        const code = source ?? fs.readFileSync(filePath, 'utf-8')
        return analyzeModuleSource(code)
      }),
      getProjectRoot: vi.fn(() => '/test'),
      updateClientComponentList: vi.fn((file: string) => [file]),
      rebuildSSRClientComponents: vi.fn(async () => Promise.resolve(true)),
    }

    getModuleByIdMock = vi.fn()
    invalidateModuleMock = vi.fn()
    hotSendMock = vi.fn()
    wsSendMock = vi.fn()

    mockServer = castMock<ViteDevServer>({
      moduleGraph: {
        getModuleById: getModuleByIdMock,
        invalidateModule: invalidateModuleMock,
      },
      environments: { client: { moduleGraph: { getModuleById: vi.fn() } } },
      hot: {
        send: hotSendMock,
      },
      ws: {
        send: wsSendMock,
      },
    })

    originalFetch = globalThis.fetch
    mockFetch = vi.fn<(...args: readonly unknown[]) => Promise<MockFetchResponse>>()
    // @ts-expect-error partial fetch mock for tests
    globalThis.fetch = mockFetch

    // @ts-expect-error partial ServerComponentBuilder mock for tests
    coordinator = new HMRCoordinator(mockBuilder, {
      url: `http://localhost:${TEST_PORT}`,
      requestHeaders: REQUEST_HEADERS,
    })
  })

  afterEach(() => {
    coordinator.dispose()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  describe('handleClientComponentUpdate', () => {
    it('should invalidate module in module graph', async () => {
      const filePath = '/test/src/components/Button.tsx'
      const mockModule = castMock<ModuleNode>({ id: filePath })

      getModuleByIdMock.mockReturnValue(mockModule)

      await coordinator.handleClientComponentUpdate(filePath, mockServer)

      expect(getModuleByIdMock).toHaveBeenCalledWith(filePath)
      expect(invalidateModuleMock).toHaveBeenCalledWith(mockModule)
    })

    it('should handle missing module gracefully', async () => {
      const filePath = '/test/src/components/Missing.tsx'

      getModuleByIdMock.mockReturnValue(undefined)

      await coordinator.handleClientComponentUpdate(filePath, mockServer)

      expect(invalidateModuleMock).not.toHaveBeenCalled()
    })

    it('should handle errors during module invalidation', async () => {
      const filePath = '/test/src/components/Error.tsx'
      const mockModule = castMock<ModuleNode>({ id: filePath })

      getModuleByIdMock.mockReturnValue(mockModule)
      invalidateModuleMock.mockImplementation(() => {
        throw new Error('Invalidation failed')
      })

      await coordinator.handleClientComponentUpdate(filePath, mockServer)

      expect(coordinator.getErrorCount()).toBeGreaterThan(0)
    })
  })

  describe('rebuildAndNotifyNow', () => {
    it('rebuilds immediately and notifies the Rust server', async () => {
      const filePath = '/test/src/app/page.tsx'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'app/page',
        bundlePath: 'dist/server/app/page_73d7a23e.js',
      })

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => Promise.resolve({ success: true }),
        text: async () => Promise.resolve(JSON.stringify({ success: true })),
      })

      const result = await coordinator.rebuildAndNotifyNow(filePath, mockServer)

      expect(mockBuilder.invalidateBuildCacheFor).toHaveBeenCalledWith(filePath)
      expect(mockBuilder.rebuildComponent).toHaveBeenCalledWith(filePath)
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/_rari/hmr'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            action: 'reload-component',
            component_id: 'app/page',
            bundle_path: 'dist/server/app/page_73d7a23e.js',
          }),
        }),
      )
      expect(hotSendMock).toHaveBeenCalledWith('rari:server-component-updated', {
        id: 'app/page',
        t: expect.any(Number),
      })
      expect(result.componentId).toBe('app/page')
    })
  })

  it('rebuilds a page only once the server has its new client components', async () => {
    const clientBuild = Promise.withResolvers<boolean>()
    vi.mocked(mockBuilder.rebuildSSRClientComponents).mockReturnValue(clientBuild.promise)
    vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
      success: true,
      componentId: 'app/page',
      bundlePath: 'dist/server/app/page.js',
    })
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => Promise.resolve({ success: true }),
      text: async () => Promise.resolve(JSON.stringify({ success: true })),
    })

    coordinator.updateClientCode('/test/src/app/page.tsx', mockServer)
    const rebuilt = coordinator.rebuildAndNotifyNow('/test/src/app/page.tsx', mockServer)
    await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)
    expect(mockBuilder.rebuildSSRClientComponents).toHaveBeenCalledOnce()
    expect(mockBuilder.rebuildComponent).not.toHaveBeenCalled()

    clientBuild.resolve(true)
    await rebuilt
    expect(mockBuilder.rebuildComponent).toHaveBeenCalledOnce()
  })

  describe('client components that are added', () => {
    const respond = (body: Readonly<Record<string, unknown>>) => ({
      ok: true,
      json: async () => Promise.resolve(body),
      text: async () => Promise.resolve(JSON.stringify(body)),
    })
    const actions = (): unknown[] =>
      mockFetch.mock.calls.map((call: readonly unknown[]) => {
        const init = call[1]
        const action: unknown = isRecord(init) ? JSON.parse(String(init.body)) : undefined
        return isRecord(action) ? action.action : undefined
      })
    const nextClientBuild = async () => vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

    beforeEach(() => {
      mockFetch.mockResolvedValue(respond({ success: true }))
      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'app/page',
        bundlePath: 'dist/server/app/page.js',
      })
    })

    it('during a client build are ready before the page that uses them', async () => {
      const firstBuild = Promise.withResolvers<boolean>()
      const secondBuild = Promise.withResolvers<boolean>()
      vi.mocked(mockBuilder.rebuildSSRClientComponents)
        .mockReturnValueOnce(firstBuild.promise)
        .mockReturnValueOnce(secondBuild.promise)

      coordinator.updateClientCode('/test/src/first.tsx', mockServer)
      await nextClientBuild()
      coordinator.updateClientCode('/test/src/second.tsx', mockServer)
      firstBuild.resolve(true)
      await vi.advanceTimersByTimeAsync(0)

      const rebuilt = coordinator.rebuildAndNotifyNow('/test/src/app/page.tsx', mockServer)
      await nextClientBuild()
      expect(mockBuilder.rebuildSSRClientComponents).toHaveBeenCalledTimes(2)
      expect(mockBuilder.rebuildComponent).not.toHaveBeenCalled()

      secondBuild.resolve(true)
      await rebuilt
      expect(mockBuilder.rebuildComponent).toHaveBeenCalledOnce()
    })

    it('refresh the open page only once the server has them', async () => {
      const reloaded = Promise.withResolvers<ReturnType<typeof respond>>()
      mockFetch.mockReturnValueOnce(reloaded.promise)
      const sent = vi.spyOn(mockServer.hot, 'send')
      vi.spyOn(coordinator, 'detectComponentType').mockReturnValue('client')

      coordinator.updateClientCode('/test/src/app/page.tsx', mockServer)
      await nextClientBuild()
      expect(actions()).toEqual(['reload-client-components'])
      expect(sent).not.toHaveBeenCalled()

      reloaded.resolve(respond({ success: true }))
      await vi.advanceTimersByTimeAsync(0)
      expect(sent).toHaveBeenCalledWith(
        'rari:server-component-updated',
        expect.objectContaining({ id: '/test/src/app/page.tsx' }),
      )
    })

    it('rebuild the pages that import them', async () => {
      const component = '/test/src/app/part.tsx'
      const page = '/test/src/app/page.tsx'
      vi.mocked(mockBuilder.getImportGraph).mockReturnValue(new Map([[component, new Set([page])]]))
      vi.spyOn(coordinator, 'detectComponentType').mockImplementation(file =>
        file === component ? 'client' : 'server',
      )

      coordinator.updateClientCode(component, mockServer)
      await nextClientBuild()

      expect(mockBuilder.rebuildComponent).toHaveBeenCalledExactlyOnceWith(page)
      expect(actions()).toEqual(['reload-client-components', 'reload-component'])
    })

    it('hold back a page that was already waiting for an earlier client build', async () => {
      const firstBuild = Promise.withResolvers<boolean>()
      const secondBuild = Promise.withResolvers<boolean>()
      vi.mocked(mockBuilder.rebuildSSRClientComponents)
        .mockReturnValueOnce(firstBuild.promise)
        .mockReturnValueOnce(secondBuild.promise)

      coordinator.updateClientCode('/test/src/first.tsx', mockServer)
      const rebuilt = coordinator.rebuildAndNotifyNow('/test/src/app/page.tsx', mockServer)
      coordinator.updateClientCode('/test/src/second.tsx', mockServer)
      await nextClientBuild()
      firstBuild.resolve(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(mockBuilder.rebuildSSRClientComponents).toHaveBeenCalledTimes(2)
      expect(mockBuilder.rebuildComponent).not.toHaveBeenCalled()

      secondBuild.resolve(true)
      await rebuilt
      expect(mockBuilder.rebuildComponent).toHaveBeenCalledOnce()
    })

    it('reach the page once the server can load them', async () => {
      const pages = { broken: '/test/src/app/a/page.tsx', fine: '/test/src/app/b/page.tsx' }
      vi.mocked(mockBuilder.updateClientComponentList)
        .mockReturnValueOnce(['/test/src/app/broken.tsx', '/test/src/app/fine.tsx'])
        .mockReturnValue([])
      vi.mocked(mockBuilder.getImportGraph).mockReturnValue(
        new Map([
          ['/test/src/app/broken.tsx', new Set([pages.broken])],
          ['/test/src/app/fine.tsx', new Set([pages.fine])],
        ]),
      )
      vi.spyOn(coordinator, 'detectComponentType').mockImplementation(file =>
        file.endsWith('page.tsx') ? 'server' : 'client',
      )
      const sent = vi.spyOn(mockServer.hot, 'send')
      const refreshed = (id: string): unknown => expect.objectContaining({ id })
      mockFetch.mockResolvedValueOnce(respond({ success: true, failed: ['src/app/broken.tsx'] }))

      coordinator.updateClientCode('/test/src/app/broken.tsx', mockServer)
      await nextClientBuild()
      expect(mockBuilder.rebuildComponent).toHaveBeenCalledExactlyOnceWith(pages.fine)
      expect(sent).toHaveBeenCalledWith(
        'rari:server-component-updated',
        refreshed('/test/src/app/fine.tsx'),
      )
      expect(sent).not.toHaveBeenCalledWith(
        'rari:server-component-updated',
        refreshed('/test/src/app/broken.tsx'),
      )

      vi.mocked(mockBuilder.rebuildSSRClientComponents).mockResolvedValue(false)
      coordinator.updateClientCode('/test/src/app/broken.tsx', mockServer)
      await nextClientBuild()
      expect(mockBuilder.rebuildComponent).toHaveBeenLastCalledWith(pages.broken)
      expect(mockBuilder.rebuildComponent).toHaveBeenCalledTimes(2)
      expect(sent).toHaveBeenCalledWith(
        'rari:server-component-updated',
        refreshed('/test/src/app/broken.tsx'),
      )
    })

    it('are loaded again after the server could not load them', async () => {
      vi.mocked(mockBuilder.updateClientComponentList).mockReturnValue([])
      vi.mocked(mockBuilder.rebuildSSRClientComponents)
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false)
      mockFetch.mockResolvedValueOnce(respond({ success: true, failed: ['src/broken.tsx'] }))

      for (let save = 0; save < 3; save += 1) {
        coordinator.updateClientCode('/test/src/broken.tsx', mockServer)
        await nextClientBuild()
      }

      expect(actions()).toEqual(['reload-client-components', 'reload-client-components'])
    })
  })

  describe('handleServerComponentUpdate', () => {
    it('should rebuild server component', async () => {
      const filePath1 = '/test/src/components/Server1.tsx'
      const filePath2 = '/test/src/components/Server2.tsx'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'server-component',
        bundlePath: 'dist/server.js',
      })

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => Promise.resolve({ success: true }),
        text: async () => Promise.resolve(JSON.stringify({ success: true })),
      })

      await coordinator.handleServerComponentUpdate(filePath1, mockServer)
      await coordinator.handleServerComponentUpdate(filePath2, mockServer)

      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(mockBuilder.rebuildComponent).toHaveBeenCalledTimes(2)
    })

    it('should notify rust server on successful rebuild', async () => {
      const filePath = '/test/src/components/Test.tsx'
      const componentId = 'test-component'
      const bundlePath = 'dist/test.js'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId,
        bundlePath,
      })

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => Promise.resolve({ success: true }),
        text: async () => Promise.resolve(JSON.stringify({ success: true })),
      })

      await coordinator.handleServerComponentUpdate(filePath, mockServer)

      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(mockFetch).toHaveBeenCalledWith(
        `http://localhost:${TEST_PORT}/_rari/hmr`,
        expect.objectContaining({
          method: 'POST',
          headers: REQUEST_HEADERS,
          body: JSON.stringify({
            action: 'reload-component',
            component_id: componentId,
            bundle_path: bundlePath,
          }),
        }),
      )
    })

    it('should send HMR update to client on success', async () => {
      const filePath = '/test/src/components/Success.tsx'
      const componentId = 'success-component'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId,
        bundlePath: 'dist/success.js',
      })

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => Promise.resolve({ success: true }),
        text: async () => Promise.resolve(JSON.stringify({ success: true })),
      })

      await coordinator.handleServerComponentUpdate(filePath, mockServer)

      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(hotSendMock).toHaveBeenCalledWith(
        'rari:server-component-updated',
        expect.objectContaining({
          id: componentId,
          t: expect.any(Number),
        }),
      )
    })

    it('should send error event on rebuild failure', async () => {
      const filePath = '/test/src/components/Fail.tsx'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: false,
        componentId: 'fail-component',
        bundlePath: '',
        error: 'Build failed',
      })

      await coordinator.handleServerComponentUpdate(filePath, mockServer)

      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(wsSendMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'custom',
          event: 'rari:hmr-error',
          data: expect.objectContaining({
            msg: expect.stringContaining('Build failed'),
          }),
        }),
      )
    })

    it('should handle rust server notification failure', async () => {
      const filePath = '/test/src/components/ServerFail.tsx'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'test',
        bundlePath: 'dist/test.js',
      })

      mockFetch.mockRejectedValue(new Error('Server not available'))

      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await coordinator.handleServerComponentUpdate(filePath, mockServer)

      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(consoleErrorSpy).toHaveBeenCalled()

      consoleErrorSpy.mockRestore()
    })

    it('should clear error state on successful update', async () => {
      const filePath = '/test/src/components/Recovery.tsx'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: false,
        componentId: 'recovery',
        bundlePath: '',
        error: 'Initial build failed',
      })

      await coordinator.handleServerComponentUpdate(filePath, mockServer)
      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(wsSendMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'custom',
          event: 'rari:hmr-error',
          data: expect.objectContaining({
            msg: expect.stringContaining('Initial build failed'),
          }),
        }),
      )

      wsSendMock.mockClear()

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'recovery',
        bundlePath: 'dist/recovery.js',
      })

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => Promise.resolve({ success: true }),
        text: async () => Promise.resolve(JSON.stringify({ success: true })),
      })

      await coordinator.handleServerComponentUpdate(filePath, mockServer)
      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(wsSendMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'custom',
          event: 'rari:hmr-error-cleared',
        }),
      )
    })
  })

  describe('detectComponentType', () => {
    it('should detect client component', () => {
      const filePath = '/test/src/components/Client.tsx'
      const code = `'use client'

export default function ClientComponent() {
  return <div>Client</div>
}`

      vi.mocked(fs.readFileSync).mockReturnValue(code)

      const type = coordinator.detectComponentType(filePath)

      expect(type).toBe('client')
    })

    it('should detect server component', () => {
      const filePath = '/test/src/components/Server.tsx'
      const code = `export default function ServerComponent() {
  return <div>Server</div>
}`

      vi.mocked(fs.readFileSync).mockReturnValue(code)

      const type = coordinator.detectComponentType(filePath)

      expect(type).toBe('server')
    })

    it('should handle double quotes for use client', () => {
      const filePath = '/test/src/components/DoubleQuote.tsx'
      const code = `"use client"

export default function Component() {
  return <div>Test</div>
}`

      vi.mocked(fs.readFileSync).mockReturnValue(code)

      const type = coordinator.detectComponentType(filePath)

      expect(type).toBe('client')
    })

    it('should ignore use client in comments', () => {
      const filePath = '/test/src/components/Comment.tsx'
      const code = `// 'use client'

export default function Component() {
  return <div>Test</div>
}`

      vi.mocked(fs.readFileSync).mockReturnValue(code)

      const type = coordinator.detectComponentType(filePath)

      expect(type).toBe('server')
    })

    it('should return unknown on file read error', () => {
      const filePath = '/test/src/components/Error.tsx'

      vi.mocked(mockBuilder.getModuleAnalysis).mockImplementation(() => {
        throw new Error('File not found')
      })

      const type = coordinator.detectComponentType(filePath)

      expect(type).toBe('unknown')
    })

    it('should detect use client with semicolon', () => {
      const filePath = '/test/src/components/Semicolon.tsx'
      const code = `'use client';

export default function Component() {
  return <div>Test</div>
}`

      vi.mocked(fs.readFileSync).mockReturnValue(code)

      const type = coordinator.detectComponentType(filePath)

      expect(type).toBe('client')
    })

    it('should detect use client with complete and incomplete block comments', () => {
      const filePath = '/test/src/components/MixedComments.tsx'
      const code = `/* comment */ 'use client' /*

export default function Component() {
  return <div>Test</div>
}`

      vi.mocked(fs.readFileSync).mockReturnValue(code)

      const type = coordinator.detectComponentType(filePath)

      expect(type).toBe('client')
    })

    it('should detect use client with multiple inline block comments', () => {
      const filePath = '/test/src/components/MultipleComments.tsx'
      const code = `/* comment1 */ 'use client' /* comment2 */ /* comment3 */

export default function Component() {
  return <div>Test</div>
}`

      vi.mocked(fs.readFileSync).mockReturnValue(code)

      const type = coordinator.detectComponentType(filePath)

      expect(type).toBe('client')
    })
  })

  describe('dispose', () => {
    it('should clear all pending timers', async () => {
      const filePath = '/test/src/components/Pending.tsx'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'pending',
        bundlePath: 'dist/pending.js',
      })

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => Promise.resolve({ success: true }),
        text: async () => Promise.resolve(JSON.stringify({ success: true })),
      })

      await coordinator.handleServerComponentUpdate(filePath, mockServer)

      coordinator.dispose()

      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(mockBuilder.rebuildComponent).not.toHaveBeenCalled()

      expect(() => {
        coordinator.dispose()
      }).not.toThrow()
    })

    it('should flush pending logs', async () => {
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      await coordinator.handleClientComponentUpdate('/test.tsx', mockServer)

      coordinator.dispose()

      expect(consoleSpy).toHaveBeenCalled()
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('[rari] HMR:'))

      consoleSpy.mockRestore()
    })
  })

  describe('error handling', () => {
    it('should track error count', async () => {
      const filePath = '/test/src/components/MultiError.tsx'

      for (let i = 0; i < 3; i++) {
        vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
          success: false,
          componentId: 'error',
          bundlePath: '',
          error: `Error ${i}`,
        })

        await coordinator.handleServerComponentUpdate(filePath, mockServer)
        await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)
      }

      expect(coordinator.getErrorCount()).toBe(3)

      const errorCalls = wsSendMock.mock.calls
        .map(call => call[0])
        .filter(isHmrErrorEventPayload)
        .filter(payload => payload.event === 'rari:hmr-error')

      expect(errorCalls.length).toBe(3)

      const lastErrorCall = errorCalls.at(-1)
      expect(lastErrorCall?.data.count).toBe(3)
    })

    it('should handle invalid server response', async () => {
      const filePath = '/test/src/components/InvalidResponse.tsx'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'test',
        bundlePath: 'dist/test.js',
      })

      mockFetch.mockResolvedValue({
        ok: true,
        text: async () => Promise.resolve('invalid json'),
        json: async () => Promise.reject(new Error('Invalid JSON')),
      })

      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await coordinator.handleServerComponentUpdate(filePath, mockServer)
      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(consoleErrorSpy).toHaveBeenCalled()

      consoleErrorSpy.mockRestore()
    })

    it('should handle concurrent updates for different files', async () => {
      const files = ['/test/src/A.tsx', '/test/src/B.tsx', '/test/src/C.tsx']

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'test',
        bundlePath: 'dist/test.js',
      })

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => Promise.resolve({ success: true }),
        text: async () => Promise.resolve(JSON.stringify({ success: true })),
      })

      await Promise.all(
        files.map(async file => coordinator.handleServerComponentUpdate(file, mockServer)),
      )

      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(mockBuilder.rebuildComponent).toHaveBeenCalledTimes(3)
    })

    it('should reset debounce timer on new update', async () => {
      const filePath = '/test/src/components/Debounce.tsx'

      vi.mocked(mockBuilder.rebuildComponent).mockResolvedValue({
        success: true,
        componentId: 'test',
        bundlePath: 'dist/test.js',
      })

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => Promise.resolve({ success: true }),
        text: async () => Promise.resolve(JSON.stringify({ success: true })),
      })

      await coordinator.handleServerComponentUpdate(filePath, mockServer)

      await vi.advanceTimersByTimeAsync(100)

      await coordinator.handleServerComponentUpdate(filePath, mockServer)

      await vi.advanceTimersByTimeAsync(TEST_DEBOUNCE_MS)

      expect(mockBuilder.rebuildComponent).toHaveBeenCalledTimes(1)
    })
  })
})
