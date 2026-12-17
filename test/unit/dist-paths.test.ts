import path from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { rari } from '../../packages/rari/src/vite/index'

const root = path.resolve('/project')

function resolveConfig(
  command: 'build' | 'serve',
  clientOutDir: string,
  currentOutDir = clientOutDir,
): void {
  const main = rari().find(plugin => plugin.name === 'rari')
  const hook: unknown = main && Reflect.get(main, 'configResolved')
  if (typeof hook !== 'function') throw new TypeError('rari plugin has no configResolved hook')
  Reflect.apply(hook, {}, [
    {
      command,
      root,
      build: { outDir: currentOutDir, assetsDir: 'assets' },
      environments: { client: { build: { outDir: clientOutDir } } },
    },
  ])
}

describe('build output location', () => {
  it.each(['dist/client', './dist/client/', path.join(root, 'dist', 'client')])(
    'accepts %s',
    outDir => {
      expect(() => {
        resolveConfig('build', outDir)
      }).not.toThrow()
    },
  )

  it.each(['dist', 'build', '../dist/client'])('rejects %s in a build', outDir => {
    expect(() => {
      resolveConfig('build', outDir)
    }).toThrow("must be 'dist/client'")
  })

  it('accepts the server environments, which build into their own folders', () => {
    expect(() => {
      resolveConfig('build', 'dist/client', 'dist/server')
    }).not.toThrow()
  })

  it('ignores the output folder outside builds, such as in test runners', () => {
    expect(() => {
      resolveConfig('serve', 'dummy-non-existing-folder')
    }).not.toThrow()
  })
})
