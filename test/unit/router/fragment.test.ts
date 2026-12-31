// @vitest-environment happy-dom
import { hasFragmentTarget } from '@rari/router/navigation/fragment'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

describe('finding the target of a fragment', () => {
  beforeEach(() => {
    document.body.innerHTML = '<h2 id="café">Café</h2><h2 id="100%">All</h2>'
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it.each(['café', 'caf%C3%A9', '100%'])('finds %s', fragment => {
    expect(hasFragmentTarget(fragment)).toBe(true)
  })

  it('finds nothing for an unknown id', () => {
    expect(hasFragmentTarget('missing')).toBe(false)
  })
})
