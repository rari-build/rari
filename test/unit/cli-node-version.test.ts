import { readFileSync } from 'node:fs'
import process from 'node:process'
import {
  getUnsupportedNodeVersionMessage,
  isSupportedNodeVersion,
  SUPPORTED_NODE_RANGE,
} from '@rari/cli/node-version'
import { getMissingBinaryMessage } from '@rari/cli/platform'
import { describe, expect, it } from 'vite-plus/test'

describe('cli node version check', () => {
  it('matches engines.node in package.json', () => {
    const pkg: unknown = JSON.parse(
      readFileSync(new URL('../../packages/rari/package.json', import.meta.url), 'utf-8'),
    )

    expect(typeof pkg === 'object' && pkg !== null).toBe(true)

    if (typeof pkg !== 'object' || pkg === null) {
      throw new TypeError('package.json must contain an object')
    }

    const engines = 'engines' in pkg ? pkg.engines : undefined

    expect(typeof engines === 'object' && engines !== null).toBe(true)

    if (typeof engines !== 'object' || engines === null || !('node' in engines)) {
      throw new TypeError('package.json must contain engines.node')
    }

    expect(typeof engines.node).toBe('string')

    if (typeof engines.node !== 'string') {
      throw new TypeError('package.json engines.node must be a string')
    }

    expect(SUPPORTED_NODE_RANGE).toBe(engines.node)
  })

  it.each([
    '24.21.0',
    '24.30.1',
    'v24.21.0',
    '26.0.0',
    '27.3.0',
    '26.0.0+build.5',
    '26.1.0-nightly20260101abc',
    '24.22.0-rc.0',
    '27.0.0-pre',
  ])('accepts %s', version => {
    expect(isSupportedNodeVersion(version)).toBe(true)
  })

  it.each([
    '22.12.0',
    '24.20.9',
    '25.9.0',
    '18.0.0',
    'garbage',
    '26.0.0-rc.1',
    '24.21.0-nightly20260101',
    '25.0.0-rc.1',
    '26.0.0.1',
    '26.0.0-',
  ])('rejects %s', version => {
    expect(isSupportedNodeVersion(version)).toBe(false)
  })

  it('accepts the Node version running the tests', () => {
    expect(getUnsupportedNodeVersionMessage(process.versions.node)).toBeNull()
  })

  it('names the required and found versions', () => {
    const message = getUnsupportedNodeVersionMessage('22.11.0')

    expect(message).toContain(`rari requires Node ${SUPPORTED_NODE_RANGE}`)
    expect(message).toContain('found 22.11.0')
    expect(message).toContain('platform binary')
  })
})

describe('missing binary message', () => {
  it('names the package and the likely causes', () => {
    const message = getMissingBinaryMessage('rari-linux-x64', '24.21.0')

    expect(message).toContain('Failed to locate rari binary for rari-linux-x64')
    expect(message).toContain(SUPPORTED_NODE_RANGE)
    expect(message).toContain('--omit=optional')
    expect(message).toContain('--include=optional')
    expect(message).toContain('supportedArchitectures')
    expect(message).toContain('npm install rari-linux-x64')
  })

  it('points at the running Node version when it is unsupported', () => {
    const message = getMissingBinaryMessage('rari-linux-x64', '22.11.0')

    expect(message).toContain('you are running 22.11.0')
  })

  it('does not blame the running Node version when it is supported', () => {
    const message = getMissingBinaryMessage('rari-linux-x64', '24.21.0')

    expect(message).not.toContain('you are running')
  })
})
