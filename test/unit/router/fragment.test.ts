// @vitest-environment happy-dom
import { followFragment, hasFragmentTarget } from '@rari/router/navigation/fragment'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

describe('finding the target of a fragment', () => {
  beforeEach(() => {
    document.body.innerHTML =
      '<h2 id="café">Café</h2><h2 id="100%">All</h2><a name="naïve">Named</a><input name="email">'
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it.each(['café', 'caf%C3%A9', '100%', 'naïve', 'na%C3%AFve'])('finds %s', fragment => {
    expect(hasFragmentTarget(fragment)).toBe(true)
  })

  it.each(['missing', 'email'])('finds nothing for %s', fragment => {
    expect(hasFragmentTarget(fragment)).toBe(false)
  })
})

describe('following a fragment', () => {
  const visited: string[] = []

  function stubLocation(address: string) {
    const page = new URL(address)
    const visit = (url: string) => {
      visited.push(new URL(url, page).href)
    }
    vi.stubGlobal('location', {
      href: page.href,
      pathname: page.pathname,
      search: page.search,
      assign: visit,
      replace: visit,
    })
    vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
  }

  afterEach(() => {
    visited.length = 0
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([{ replace: false }, { replace: true }])(
    'stays on the site when the path starts with two slashes: %o',
    options => {
      stubLocation('https://app.example//other.example/page?a=1#old')
      followFragment('answer', options)
      expect(visited).toEqual(['https://app.example//other.example/page?a=1#answer'])
    },
  )

  it('keeps an empty fragment, so the page does not reload', () => {
    stubLocation('https://app.example/page')
    followFragment('')
    expect(visited).toEqual(['https://app.example/page#'])
  })
})
