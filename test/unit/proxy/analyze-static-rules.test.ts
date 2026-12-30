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

function bodyOf(...statements: readonly string[]): string {
  return `export function proxy(request) {\n${statements.join('\n')}\n}\n`
}

const PATHNAME = 'const { pathname } = request.rariUrl'
const NEXT = 'return RariResponse.next()'

describe('proxies a static rule would change', () => {
  it.each([
    [
      'a relative destination',
      [PATHNAME, `if (['/a/b'].includes(pathname)) ${redirectTo('new')}`, NEXT],
    ],
    [
      'another base URL',
      [
        PATHNAME,
        "if (pathname === '/a') return RariResponse.redirect(new URL('/new', 'https://auth.example'), 308)",
        NEXT,
      ],
    ],
    [
      'a protocol-relative destination',
      [PATHNAME, `if (pathname === '/a') ${redirectTo('//b.dev')}`, NEXT],
    ],
    [
      'a destination the URL parser rewrites',
      [PATHNAME, `if (pathname === '/a') ${redirectTo('/b/../c')}`, NEXT],
    ],
    [
      'a destination that only adds a slash',
      [PATHNAME, `if (pathname === '/a') ${redirectTo('/a/')}`, NEXT],
    ],
    [
      'a transformed path',
      [
        PATHNAME,
        'const normalizedPath = pathname.toLowerCase()',
        `if (['/a'].includes(normalizedPath)) ${redirectTo('/new')}`,
        NEXT,
      ],
    ],
    ['an unknown path variable', [`if (pathname === '/a') ${redirectTo('/new')}`, NEXT]],
    [
      'an interpolated path',
      [PATHNAME, `if (pathname === \`/old/\${request.method}\`) ${redirectTo('/new')}`, NEXT],
    ],
    [
      'a source with a trailing slash',
      [PATHNAME, `if (pathname === '/a/') ${redirectTo('/new')}`, NEXT],
    ],
    [
      'the root compared without its slash',
      [
        "const path = request.rariUrl.pathname.replace(/\\/$/, '')",
        `if (path === '/') ${redirectTo('/new')}`,
        NEXT,
      ],
    ],
    [
      'an enclosing condition',
      [
        PATHNAME,
        `if (request.method === 'GET') { if (['/a'].includes(pathname)) ${redirectTo('/new')} }`,
        NEXT,
      ],
    ],
    [
      'an earlier response',
      [
        PATHNAME,
        "if (request.method !== 'GET') return new Response(null, { status: 405 })",
        `if (pathname === '/a') ${redirectTo('/new')}`,
        NEXT,
      ],
    ],
    [
      'an early return without a final one',
      [
        PATHNAME,
        "if (request.method !== 'GET') return",
        `if (pathname === '/a') ${redirectTo('/new')}`,
      ],
    ],
    [
      'an else branch',
      [PATHNAME, `if (pathname === '/a') ${redirectTo('/new')}`, `else ${redirectTo('/b')}`],
    ],
    [
      'a side effect',
      [PATHNAME, 'track(pathname)', `if (pathname === '/a') ${redirectTo('/new')}`, NEXT],
    ],
    [
      'a status the server would change',
      [
        PATHNAME,
        "if (pathname === '/a') return RariResponse.redirect(new URL('/new', request.url), 301)",
        NEXT,
      ],
    ],
    [
      'a changed request',
      [
        PATHNAME,
        `if (pathname === '/a') ${redirectTo('/new')}`,
        "return RariResponse.next({ request: { headers: { a: 'b' } } })",
      ],
    ],
  ])('stays in JavaScript with %s', (_name, statements) => {
    expect(analyzeProxySource(bodyOf(...statements))).toMatchObject(RUNTIME)
  })

  it('stays in JavaScript when the module runs code or fails to parse', () => {
    const proxy = bodyOf(PATHNAME, `if (pathname === '/a') ${redirectTo('/new')}`, NEXT)

    expect(analyzeProxySource(`setup()\n${proxy}`)).toMatchObject(RUNTIME)
    expect(analyzeProxySource(`const URL = Other\n${proxy}`)).toMatchObject(RUNTIME)
    expect(analyzeProxySource(`${proxy}\nconst = `)).toMatchObject(RUNTIME)
    expect(analyzeProxySource('export const other = 1')).toMatchObject(RUNTIME)
  })
})

describe('proxies that match their static rules', () => {
  it.each([
    ['a destructured path', PATHNAME, 'pathname'],
    ['a renamed path', 'const { pathname: path } = request.rariUrl', 'path'],
    ['a path from the request URL', 'const { pathname } = new URL(request.url)', 'pathname'],
    [
      'a path without its trailing slash',
      "const path = request.rariUrl.pathname.replace(/\\/$/, '')",
      'path',
    ],
  ])('extracts %s', (_name, binding, ref) => {
    const code = bodyOf(binding, `if (${ref} === '/a') ${redirectTo('/new?from=a')}`, NEXT)

    expect(analyzeProxySource(code)).toEqual({
      requiresRuntime: false,
      rules: [rule('/a', '/new?from=a')],
    })
  })

  it('extracts typed arrow functions, rewrites and external redirects', () => {
    const code = `
      import type { RariRequest } from 'rari'
      import { RariResponse } from 'rari'
      // RariResponse.redirect(new URL('/ignored', request.url))
      export const proxy = async (request: RariRequest) => {
        const { pathname }: { pathname: string } = request.rariUrl
        if ('/a' === pathname) {
          return RariResponse.rewrite(new URL('/b', request.url))
        }
        if (pathname === '/c') return RariResponse.redirect(new URL('https://x.dev/d', request.url))
        return RariResponse.next()
      }
    `

    expect(analyzeProxySource(code)).toEqual({
      requiresRuntime: false,
      rules: [
        { source: '/a', type: 'rewrite', destination: '/b' },
        { source: '/c', type: 'redirect', destination: 'https://x.dev/d', permanent: false },
      ],
    })
  })
})

describe('getProxyRuntimeWarning', () => {
  function warningFor(...statements: readonly string[]) {
    return getProxyRuntimeWarning('src/proxy.ts', bodyOf(PATHNAME, ...statements, NEXT))
  }

  it('points at the first line that needs JavaScript', () => {
    const redirect = `if (pathname === '/a') ${redirectTo('/new')}`

    expect(
      warningFor(redirect, `if (pathname.startsWith('/old')) ${redirectTo('/new')}`),
    ).toContain('src/proxy.ts runs JavaScript on every request it matches, because of line 4')
    expect(warningFor('if (blocked(pathname)) return RariResponse.next()', redirect)).toContain(
      'because of line 3',
    )
  })

  it.each([
    ['static proxies', "['/a'].includes(pathname)"],
    ['proxies that read cookies', "request.cookies.has('a') && pathname.startsWith('/a')"],
    ['proxies that read the method', "request.method === 'GET' && pathname === '/a'"],
  ])('stays quiet for %s', (_name, condition) => {
    expect(warningFor(`if (${condition}) ${redirectTo('/new')}`)).toBeUndefined()
  })
})
