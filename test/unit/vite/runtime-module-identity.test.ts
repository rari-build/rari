import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rari } from '@rari/vite'
import { describe, expect, it, vi } from 'vite-plus/test'

const RUNTIME_FILE = path
  .resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../packages/rari/src/runtime/entry-client.ts',
  )
  .replaceAll('\\', '/')

type Resolve = (
  id: string,
  importer: string,
  options: Readonly<{ skipSelf: boolean }>,
) => { readonly id: string } | null

function resolveFromVirtualModule(resolve: Resolve): unknown {
  const plugin = rari({ projectRoot: '/app' }).find(({ name }) => name === 'rari')
  const hook: unknown = plugin && Reflect.get(plugin, 'resolveId')
  if (typeof hook !== 'function') throw new TypeError('rari has no resolveId hook')
  return Reflect.apply(hook, { resolve }, [
    './entry-client.ts',
    'virtual:app-router-provider.tsx',
    { isEntry: false },
  ])
}

describe('runtime files imported by virtual modules', () => {
  it('get the same id Vite gives every other import of that file', async () => {
    const resolve = vi.fn<Resolve>(id => ({ id: `${id}?v=abc123` }))

    expect(await resolveFromVirtualModule(resolve)).toBe(`${RUNTIME_FILE}?v=abc123`)
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      RUNTIME_FILE,
      'virtual:app-router-provider.tsx',
      { skipSelf: true },
    )
  })

  it('fall back to the file path when Vite does not resolve it', async () => {
    expect(await resolveFromVirtualModule(() => null)).toBe(RUNTIME_FILE)
  })
})
