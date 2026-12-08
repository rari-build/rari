import process from 'node:process'
import { isFlyEnvironment } from '@rari/cli'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

describe('cli platform detection', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = {}
  })

  afterEach(() => {
    process.env = originalEnv
  })

  describe('isFlyEnvironment', () => {
    it('detects Fly from FLY_APP_NAME', () => {
      process.env.FLY_APP_NAME = 'my-app'
      expect(isFlyEnvironment()).toBe(true)
    })

    it('detects Fly from FLY_MACHINE_ID', () => {
      process.env.FLY_MACHINE_ID = '148ed599e12e08'
      expect(isFlyEnvironment()).toBe(true)
    })

    it('detects Fly from FLY_ALLOC_ID', () => {
      process.env.FLY_ALLOC_ID = 'alloc-id'
      expect(isFlyEnvironment()).toBe(true)
    })

    it('ignores empty Fly variables', () => {
      process.env.FLY_APP_NAME = ''
      process.env.FLY_MACHINE_ID = ''
      process.env.FLY_ALLOC_ID = ''
      expect(isFlyEnvironment()).toBe(false)
    })

    it('returns false when no Fly variables are set', () => {
      expect(isFlyEnvironment()).toBe(false)
    })
  })
})
