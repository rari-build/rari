import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const addon = {
  detectUseCache: () => true,
  transformUseCache: () => ({
    code: 'transformed',
    needsReactCache: false,
    needsCacheWrapper: true,
    needsRegisterRef: false,
  }),
}

describe('loading a locally built addon that has no index.js', () => {
  const load = vi.fn<(file: string) => unknown>()

  beforeEach(() => {
    vi.resetModules()
    vi.doMock('node:fs', () => ({
      existsSync: (file: string) => file.endsWith('rari_use_cache.node'),
    }))
    vi.doMock('node:module', () => ({ createRequire: () => load }))
  })

  afterEach(() => {
    vi.doUnmock('node:fs')
    vi.doUnmock('node:module')
    vi.resetModules()
  })

  it('uses the binary itself', async () => {
    load.mockReturnValue(addon)
    const native = await import('@rari/use-cache')

    expect(load).toHaveBeenCalledWith(expect.stringMatching(/rari_use_cache\.node$/))
    expect(native.requireNativeAddon()).toBe(addon)
    expect(native.isNativeAddonAvailable()).toBe(true)
    expect(native.transformUseCache('', { filename: 'a.ts' }).code).toBe('transformed')
  })

  it('reports a binary that cannot be loaded', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    load.mockImplementation(() => {
      throw new Error('wrong architecture')
    })

    await expect(import('@rari/use-cache')).rejects.toThrow('wrong architecture')
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('rari_use_cache.node'),
      expect.any(Error),
    )
  })
})
