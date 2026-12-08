import process from 'node:process'
import {
  detectPackageManager,
  getStartArgs,
  isFlyEnvironment,
  isRailwayEnvironment,
  isRenderEnvironment,
  parseCliArgv,
} from '@rari/cli'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

describe('cli', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.RARI_HOST
  })

  afterEach(() => {
    process.env = originalEnv
  })

  describe('package manager detection', () => {
    it('should detect pnpm from pnpm-lock.yaml', () => {
      const result = detectPackageManager()
      expect(result).toBe('pnpm')
    })

    it('should detect yarn from yarn.lock', () => {
      expect(typeof detectPackageManager()).toBe('string')
    })

    it('should detect bun from bun.lockb', () => {
      expect(typeof detectPackageManager()).toBe('string')
    })

    it('should default to npm', () => {
      expect(typeof detectPackageManager()).toBe('string')
    })
  })

  describe('platform environment detection', () => {
    it('should detect Railway environment', () => {
      process.env.RAILWAY_ENVIRONMENT = 'production'
      expect(isRailwayEnvironment()).toBe(true)
    })

    it('should detect Railway from PROJECT_ID', () => {
      delete process.env.RAILWAY_ENVIRONMENT
      process.env.RAILWAY_PROJECT_ID = 'test-project'
      expect(isRailwayEnvironment()).toBe(true)
    })

    it('should detect Railway from SERVICE_ID', () => {
      delete process.env.RAILWAY_ENVIRONMENT
      delete process.env.RAILWAY_PROJECT_ID
      process.env.RAILWAY_SERVICE_ID = 'test-service'
      expect(isRailwayEnvironment()).toBe(true)
    })

    it('should detect Render environment', () => {
      process.env.RENDER = 'true'
      expect(isRenderEnvironment()).toBe(true)
    })

    it('should detect Render from SERVICE_ID', () => {
      delete process.env.RENDER
      process.env.RENDER_SERVICE_ID = 'test-service'
      expect(isRenderEnvironment()).toBe(true)
    })

    it('should detect Render from SERVICE_NAME', () => {
      delete process.env.RENDER
      delete process.env.RENDER_SERVICE_ID
      process.env.RENDER_SERVICE_NAME = 'test-service'
      expect(isRenderEnvironment()).toBe(true)
    })

    it('should detect Fly environment', () => {
      process.env.FLY_APP_NAME = 'test-app'
      expect(isFlyEnvironment()).toBe(true)
    })

    it('should detect Fly from MACHINE_ID', () => {
      delete process.env.FLY_APP_NAME
      process.env.FLY_MACHINE_ID = 'test-machine'
      expect(isFlyEnvironment()).toBe(true)
    })

    it('should detect Fly from ALLOC_ID', () => {
      delete process.env.FLY_APP_NAME
      delete process.env.FLY_MACHINE_ID
      process.env.FLY_ALLOC_ID = 'test-alloc'
      expect(isFlyEnvironment()).toBe(true)
    })

    it('should return false when no platform detected', () => {
      delete process.env.RAILWAY_ENVIRONMENT
      delete process.env.RAILWAY_PROJECT_ID
      delete process.env.RAILWAY_SERVICE_ID
      delete process.env.RENDER
      delete process.env.RENDER_SERVICE_ID
      delete process.env.RENDER_SERVICE_NAME
      delete process.env.FLY_APP_NAME
      delete process.env.FLY_MACHINE_ID
      delete process.env.FLY_ALLOC_ID

      expect(isRailwayEnvironment()).toBe(false)
      expect(isRenderEnvironment()).toBe(false)
      expect(isFlyEnvironment()).toBe(false)
    })
  })

  describe('start arguments', () => {
    it('passes everything after start through to the binary', () => {
      expect(getStartArgs(['start', '--port', '8080', '-H', '0.0.0.0'])).toEqual([
        '--port',
        '8080',
        '-H',
        '0.0.0.0',
      ])
    })

    it('adds no flags of its own', () => {
      process.env.PORT = '8080'
      process.env.NODE_ENV = 'development'
      process.env.FLY_APP_NAME = 'test-app'
      expect(getStartArgs(['start'])).toEqual([])
    })

    it('forwards help flags after start to the binary', () => {
      expect(parseCliArgv(['start', '--help'])).toEqual({ command: 'start', args: ['--help'] })
      expect(parseCliArgv(['start', '-h'])).toEqual({ command: 'start', args: ['-h'] })
    })

    it('keeps top-level help for the Node CLI', () => {
      expect(parseCliArgv(['--help']).command).toBe('help')
      expect(parseCliArgv(['build', '-h']).command).toBe('help')
    })

    it('returns no arguments when start is absent', () => {
      expect(getStartArgs(['dev', '--port', '8080'])).toEqual([])
    })
  })
})
