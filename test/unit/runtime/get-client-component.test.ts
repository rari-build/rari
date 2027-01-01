import type { ComponentInfo, GlobalWithRari } from '@rari/runtime/shared/types'
import {
  clientComponentsSettled,
  installRscChunkLoader,
  replaceUpdatedClientComponent,
  requireClientComponent,
} from '@rari/runtime/shared/get-client-component'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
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

function loadedComponent(path: string): ComponentInfo {
  return {
    id: path,
    path,
    type: 'client',
    registered: true,
    component: { default: () => null, Named: () => null },
  }
}

describe('requireClientComponent id resolution', () => {
  it('resolves an exact manifest id', () => {
    const entry = loadedComponent('src/components/Foo.tsx')
    setClientComponents({ 'src/components/Foo.tsx#default': entry })

    try {
      expect(requireModule('src/components/Foo.tsx#default').default).toBeTypeOf('function')
    } finally {
      setClientComponents({})
    }
  })

  it('resolves a non-primary export through the module path', () => {
    const entry = loadedComponent('src/components/Foo.tsx')
    setClientComponents({ 'src/components/Foo.tsx': entry })

    try {
      expect(requireClientComponent('src/components/Foo.tsx#Named')).not.toEqual({})
    } finally {
      setClientComponents({})
    }
  })

  it('does not guess between modules that share a path suffix', () => {
    setClientComponents({
      'src/a/components/Button.tsx': loadedComponent('src/a/components/Button.tsx'),
      'src/b/components/Button.tsx': loadedComponent('src/b/components/Button.tsx'),
    })

    try {
      expect(requireClientComponent('components/Button.tsx#default')).toEqual({})
      expect(requireClientComponent('Button.tsx')).toEqual({})
    } finally {
      setClientComponents({})
    }
  })
})

describe('__rari_chunk_load__', () => {
  const id = 'src/components/Widget.tsx'

  function pendingComponent(loader: () => Promise<unknown>): ComponentInfo {
    return { id, path: id, type: 'client', registered: false, loader }
  }

  async function loadChunk(chunkId: string): Promise<unknown> {
    return (globalThis as GlobalWithChunkLoader).__rari_chunk_load__!(chunkId)
  }

  beforeEach(() => {
    vi.stubGlobal('window', {})
    installRscChunkLoader()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    setClientComponents({})
  })

  it('loads the component once and makes it requirable', async () => {
    const Widget = () => null
    const loader = vi.fn(async () => Promise.resolve({ default: Widget }))
    setClientComponents({ [id]: pendingComponent(loader) })

    expect(requireClientComponent(`${id}#default`)).toEqual({})
    await Promise.all([loadChunk(id), loadChunk(id)])
    await loadChunk(id)

    expect(loader).toHaveBeenCalledTimes(1)
    expect(requireModule(`${id}#default`).default).toBe(Widget)
  })

  it('rejects when the component fails to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const loadError = new Error('chunk load failed')
    setClientComponents({ [id]: pendingComponent(async () => Promise.reject(loadError)) })

    await expect(loadChunk(id)).rejects.toBe(loadError)
  })

  it('reports settled only after started loads finish, including failed ones', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const load = Promise.withResolvers<unknown>()
    setClientComponents({ [id]: pendingComponent(async () => load.promise) })

    const chunk = loadChunk(id)
    let settled = false
    const waiting = clientComponentsSettled().then(() => {
      settled = true
    })
    await new Promise(resolve => {
      setTimeout(resolve, 0)
    })
    expect(settled).toBe(false)

    load.reject(new Error('offline'))
    await expect(chunk).rejects.toThrow('offline')
    await waiting
    expect(settled).toBe(true)
  })
})

describe('requireClientComponent exports', () => {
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

describe('replaceUpdatedClientComponent', () => {
  const updated = { default: () => 'new', Named: () => 'new' }

  afterEach(() => {
    Reflect.deleteProperty(globalThis, '~clientComponents')
  })

  it.each([
    ['src/a.tsx', '/src/a.tsx'],
    ['/elsewhere/a.tsx', '/@fs/elsewhere/a.tsx'],
    ['C:/elsewhere/a.tsx', '/@fs/C:/elsewhere/a.tsx'],
  ])('uses the updated module for %s', async (path, url) => {
    setClientComponents({ [path]: loadedComponent(path) })

    await replaceUpdatedClientComponent(url, async () => Promise.resolve(updated))

    expect(requireModule(path).default).toBe(updated.default)
  })

  it('recognizes a component by the address the dev server gave it', async () => {
    const path = 'src/a.tsx'
    setClientComponents({ [path]: { ...loadedComponent(path), url: '/web/src/a.tsx' } })

    await replaceUpdatedClientComponent('/web/src/a.tsx', async () => Promise.resolve(updated))

    expect(requireModule(path).default).toBe(updated.default)
  })

  it('leaves components alone when they have not loaded or were not updated', async () => {
    setClientComponents({
      'src/a.tsx': { ...loadedComponent('src/a.tsx'), component: null },
      'src/b.tsx': loadedComponent('src/b.tsx'),
    })
    const load = vi.fn<() => Promise<unknown>>()

    await replaceUpdatedClientComponent('/src/a.tsx', load)
    await replaceUpdatedClientComponent('/src/c.tsx', load)

    expect(load).not.toHaveBeenCalled()
  })
})

describe('a client component added while the dev server runs', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, '~clientComponents')
  })

  it.each([
    ['src/new.tsx', true],
    ['virtual:new.tsx', false],
    ['rari/image', false],
  ])('%s is registered: %s', async (id, registered) => {
    const components: NonNullable<GlobalWithRari['~clientComponents']> = {}
    setClientComponents(components)
    installRscChunkLoader()
    vi.spyOn(console, 'error').mockReturnValue(undefined)

    const { __rari_chunk_load__: load } = globalThis as GlobalWithChunkLoader
    await load?.(id).catch(() => {})

    expect(Object.keys(components)).toEqual(registered ? [id] : [])
  })
})
