import type { ComponentInfo, GlobalWithRari } from '@rari/runtime/shared/types'
import {
  installRscChunkLoader,
  requireClientComponent,
} from '@rari/runtime/shared/get-client-component'
import { describe, expect, it, vi } from 'vite-plus/test'
import { isThenable } from '../../helpers/is-thenable'
import { castMock } from '../../helpers/mock-cast'

interface RequiredClientModule {
  default: (props?: Readonly<Record<string, unknown>>) => unknown
}

type GlobalWithChunkLoader = typeof globalThis & {
  __rari_chunk_load__?: (chunkId: string) => Promise<unknown>
}

// oxlint-disable typescript/prefer-readonly-parameter-types
function setClientComponents(
  components: Readonly<NonNullable<GlobalWithRari['~clientComponents']>>,
) {
  Reflect.set(globalThis, '~clientComponents', components)
}
// oxlint-enable typescript/prefer-readonly-parameter-types

function requireModule(id: string): RequiredClientModule {
  const module: unknown = requireClientComponent(id)
  if (typeof module !== 'object' || module === null || !('default' in module))
    throw new Error('expected client module')

  return castMock<RequiredClientModule>(module)
}

function lazyComponent(path: string): ComponentInfo {
  return {
    id: path,
    path,
    type: 'client',
    registered: false,
    loader: async () => Promise.resolve({ default: () => null, Named: () => null }),
  }
}

describe('requireClientComponent id resolution', () => {
  it('resolves an exact manifest id', () => {
    const entry = lazyComponent('src/components/Foo.tsx')
    setClientComponents({ 'src/components/Foo.tsx#default': entry })

    try {
      expect(requireModule('src/components/Foo.tsx#default').default).toBeTypeOf('function')
      expect(entry.loadPromise).toBeDefined()
    } finally {
      setClientComponents({})
    }
  })

  it('resolves a non-primary export through the module path', () => {
    const entry = lazyComponent('src/components/Foo.tsx')
    setClientComponents({ 'src/components/Foo.tsx': entry })

    try {
      expect(requireClientComponent('src/components/Foo.tsx#Named')).not.toEqual({})
      expect(entry.loadPromise).toBeDefined()
    } finally {
      setClientComponents({})
    }
  })

  it('does not guess between modules that share a path suffix', () => {
    setClientComponents({
      'src/a/components/Button.tsx': lazyComponent('src/a/components/Button.tsx'),
      'src/b/components/Button.tsx': lazyComponent('src/b/components/Button.tsx'),
    })

    try {
      expect(requireClientComponent('components/Button.tsx#default')).toEqual({})
      expect(requireClientComponent('Button.tsx')).toEqual({})
    } finally {
      setClientComponents({})
    }
  })
})

describe('requireClientComponent lazy load errors', () => {
  it('throws the stored error synchronously after a failed load', async () => {
    const loadError = new Error('network failure')
    const componentInfo: ComponentInfo = {
      id: 'BrokenWidget',
      path: 'src/components/BrokenWidget.tsx',
      type: 'client',
      registered: false,
      loader: async () => Promise.reject(loadError),
    }

    setClientComponents({
      BrokenWidget: componentInfo,
    })

    vi.spyOn(console, 'error').mockImplementation(() => {})

    const suspenseModule = requireModule('BrokenWidget')
    const loadPromise = componentInfo.loadPromise!
    await expect(loadPromise).rejects.toBe(loadError)
    expect(componentInfo.loadError).toBe(loadError)

    const Suspended = suspenseModule.default
    expect(() => Suspended({})).toThrow(loadError)

    const moduleAfterFailure = requireModule('BrokenWidget')
    expect(() => moduleAfterFailure.default({})).toThrow(loadError)

    vi.restoreAllMocks()
    setClientComponents({})
  })

  it('throws the pending load promise while the chunk is loading', () => {
    let resolveLoad!: (value: Readonly<{ default: () => null }>) => void
    const pendingLoad = new Promise<{ default: () => null }>(resolve => {
      resolveLoad = resolve
    })

    const componentInfo: ComponentInfo = {
      id: 'PendingWidget',
      path: 'src/components/PendingWidget.tsx',
      type: 'client',
      registered: false,
      loader: async () => pendingLoad,
    }

    setClientComponents({
      PendingWidget: componentInfo,
    })

    const suspenseModule = requireModule('PendingWidget')
    let thrown: unknown
    try {
      suspenseModule.default({})
    } catch (error) {
      thrown = error
    }

    expect(isThenable(thrown)).toBe(true)
    expect(thrown).toBe(componentInfo.loadPromise)
    expect(componentInfo.loadPromise).toBeDefined()

    resolveLoad({ default: () => null })
    setClientComponents({})
  })

  it('rejects cached chunk load failures from __rari_chunk_load__', async () => {
    vi.stubGlobal('window', {})

    const loadError = new Error('chunk load failed')
    const componentInfo: ComponentInfo = {
      id: 'BrokenChunk',
      path: 'src/components/BrokenChunk.tsx',
      type: 'client',
      registered: false,
      loadError,
      loader: async () => Promise.reject(loadError),
    }

    setClientComponents({
      BrokenChunk: componentInfo,
    })

    try {
      installRscChunkLoader()

      await expect(
        (globalThis as GlobalWithChunkLoader).__rari_chunk_load__?.('BrokenChunk'),
      ).rejects.toBe(loadError)
    } finally {
      vi.unstubAllGlobals()
      setClientComponents({})
    }
  })

  it('returns Context $$typeof exports for client module ids', () => {
    const context = { $$typeof: Symbol.for('react.context'), _currentValue: null }
    const label = () => null
    const componentInfo: ComponentInfo = {
      id: 'demo-user-context',
      path: 'src/app/context-from-rsc/demo-user-context.tsx',
      type: 'client',
      registered: true,
      component: {
        DemoUserContext: context,
        DemoUserLabel: label,
      },
      exportName: 'DemoUserContext',
    }

    setClientComponents({
      'src/app/context-from-rsc/demo-user-context.tsx#DemoUserContext': componentInfo,
    })

    try {
      const module = castMock<{ DemoUserContext: unknown; default: unknown }>(
        requireClientComponent('src/app/context-from-rsc/demo-user-context.tsx#DemoUserContext'),
      )
      expect(module.DemoUserContext).toBe(context)
      expect(module.default).toBe(context)
    } finally {
      setClientComponents({})
    }
  })
})
