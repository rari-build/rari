import { analyzeProxySource, getProxyRuntimeWarning } from '@rari/proxy/build/analyze'
import { describe, expect, it } from 'vite-plus/test'

function redirectTo(destination: string): string {
  return `return RariResponse.redirect(new URL('${destination}', request.url), 308)`
}

function proxyWith(...statements: readonly string[]): string {
  return `
    export function proxy(request) {
      const { pathname } = request.rariUrl
      ${statements.join('\n      ')}
      return RariResponse.next()
    }
  `
}

function rule(source: string, destination: string) {
  return { source, type: 'redirect', destination, permanent: true }
}

const RUNTIME = { requiresRuntime: true, rules: [] }

describe('static rules from path lists', () => {
  it.each([
    ["['/a', '/b'].includes(pathname)", ['/a', '/b']],
    ['["/a", `/b`,].includes( pathname )', ['/a', '/b']],
    ["[\n      '/a',\n      '/b',\n    ].includes(pathname)", ['/a', '/b']],
    ["pathname === '/x' || ['/a', '/b'].includes(pathname)", ['/x', '/a', '/b']],
    ["['/a'].includes(request.rariUrl.pathname)", ['/a']],
  ])('extracts %s', (condition, sources) => {
    const analysis = analyzeProxySource(proxyWith(`if (${condition})`, redirectTo('/new')))

    expect(analysis).toEqual({
      requiresRuntime: false,
      rules: sources.map(source => rule(source, '/new')),
    })
  })

  it('extracts a braced body', () => {
    const code = proxyWith("if (['/a'].includes(pathname)) {", redirectTo('/new'), '}')

    expect(analyzeProxySource(code)).toEqual({
      requiresRuntime: false,
      rules: [rule('/a', '/new')],
    })
  })

  it.each([
    "!['/a'].includes(pathname)",
    "['/a'].includes(pathname) && request.method === 'GET'",
    "['/a', other].includes(pathname)",
    "['/a', ...others].includes(pathname)",
    "['/a'].includes(request.method)",
    "['/a'].includes(pathname, 1)",
    "['/a'].includes(pathname) === false",
    "['/a'].includes(pathname) || pathname.includes('/b')",
    'paths.includes(pathname)',
    "pathname.includes('/a')",
    '[].includes(pathname)',
  ])('keeps %s in JavaScript', condition => {
    const code = proxyWith(`if (${condition})`, redirectTo('/new'))

    expect(analyzeProxySource(code)).toMatchObject(RUNTIME)
  })

  it('keeps a list in JavaScript when it guards something else', () => {
    const code = proxyWith(
      "if (['/a'].includes(pathname)) return RariResponse.next()",
      "if (pathname === '/b')",
      redirectTo('/new'),
    )

    expect(analyzeProxySource(code)).toMatchObject(RUNTIME)
  })
})

describe('redirects that cannot become static rules', () => {
  it.each([
    ['a helper call', `if (isOld(pathname)) ${redirectTo('/other')}`],
    ['a statement before the return', `if (old) { log(); ${redirectTo('/other')} }`],
    [
      'a computed destination',
      "if (pathname === '/b') return RariResponse.redirect(new URL(target, request.url))",
    ],
  ])('keeps every redirect in JavaScript with %s', (_name, statement) => {
    const code = proxyWith("if (pathname === '/a')", redirectTo('/new'), statement)

    expect(analyzeProxySource(code)).toMatchObject(RUNTIME)
  })
})

describe('early returns', () => {
  it('keeps redirects in JavaScript when an earlier return can skip them', () => {
    const code = proxyWith(
      "if (request.method !== 'GET') return RariResponse.next()",
      "if (pathname === '/a')",
      redirectTo('/new'),
    )

    expect(analyzeProxySource(code)).toMatchObject(RUNTIME)
  })
})

describe('bare early returns', () => {
  it.each(['return', 'return;', 'return undefined', '{ return }'])('sees `%s`', statement => {
    const code = proxyWith(
      `if (request.method !== 'GET') ${statement}`,
      "if (pathname === '/a')",
      redirectTo('/new'),
    )

    expect(analyzeProxySource(code)).toMatchObject(RUNTIME)
  })
})

describe('getProxyRuntimeWarning', () => {
  function warningFor(...statements: readonly string[]) {
    return getProxyRuntimeWarning('src/proxy.ts', proxyWith(...statements))
  }

  it('names the path test that needs JavaScript', () => {
    expect(warningFor("if (pathname.startsWith('/old'))", redirectTo('/new'))).toContain(
      'src/proxy.ts runs JavaScript on every request it matches, because it uses `.startsWith()`',
    )
  })

  it('explains redirects that are not plain path checks', () => {
    expect(warningFor(`if (isOld(pathname)) ${redirectTo('/new')}`)).toContain(
      'some of its redirects or rewrites are not plain path checks',
    )
  })

  it.each([
    ['static proxies', "if (['/a'].includes(pathname))"],
    ['proxies that read the request', "if (request.cookies.has('a') && pathname.startsWith('/a'))"],
  ])('stays quiet for %s', (_name, condition) => {
    expect(warningFor(condition, redirectTo('/new'))).toBeUndefined()
  })
})
