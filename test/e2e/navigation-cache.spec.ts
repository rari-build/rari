import type { APIRequestContext, APIResponse } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { get } from 'node:http'
import { expect, test } from '@playwright/test'
import { linkClickHeaders } from './shared/link-click'

type Click = Parameters<typeof linkClickHeaders>[0] & { readonly to: string }

async function click(request: APIRequestContext, options: Click): Promise<APIResponse> {
  return request.get(options.to, { headers: linkClickHeaders(options) })
}

function uniqueQuery(): string {
  return `?navigation-cache=${randomUUID()}`
}

function cacheResult(response: APIResponse): string | undefined {
  return response.headers()['x-cache']
}

function pageKeys(body: string, pathname: string): number[] {
  return [...body.matchAll(/"([^"]+):(\d+)"/g)]
    .filter(([, path]) => path === pathname)
    .map(([, , id]) => Number(id))
}

function withoutNavigationIds(body: string): string {
  return body.replaceAll(/:\d+"/g, ':id"')
}

test.describe('Link clicks and the page cache', () => {
  test('a second click is answered from the cache with its own page key', async ({ request }) => {
    const to = `/about${uniqueQuery()}`
    const first = await click(request, { from: '/', to, navigationId: 7 })
    const second = await click(request, { from: '/', to, navigationId: 12345 })
    const firstBody = await first.text()
    const secondBody = await second.text()

    expect(cacheResult(first)).toBe('MISS')
    expect(cacheResult(second)).toBe('HIT')

    expect(new Set(pageKeys(firstBody, '/about'))).toEqual(new Set([7]))
    expect(new Set(pageKeys(secondBody, '/about'))).toEqual(new Set([12345]))
    expect(withoutNavigationIds(secondBody)).toBe(withoutNavigationIds(firstBody))

    for (const name of ['vary', 'x-rari-metadata', 'content-type', 'x-rari-stale-time'])
      expect(second.headers()[name], name).toBe(first.headers()[name])
    expect(Object.keys(second.headers()).sort()).toEqual(Object.keys(first.headers()).sort())
  })

  test('a slow page is only slow for the first click', async ({ request }) => {
    const options = { from: '/', to: `/in-page-links/slow${uniqueQuery()}` }
    await click(request, { ...options, navigationId: 1 })

    const startedAt = Date.now()
    const second = await click(request, { ...options, navigationId: 2 })

    expect(await second.text()).toContain('Slow part')
    expect(Date.now() - startedAt).toBeLessThan(1000)
  })

  test('clicks that keep different layouts do not share a response', async ({ request }) => {
    const to = `/server-layout/other${uniqueQuery()}`
    const outside = await click(request, { from: '/about', to, navigationId: 1 })
    const inside = await click(request, { from: '/server-layout', to, navigationId: 2 })
    expect(cacheResult(inside)).toBe('MISS')
    const outsideBody = withoutNavigationIds(await outside.text())
    const insideBody = withoutNavigationIds(await inside.text())
    expect(insideBody).not.toBe(outsideBody)

    const outsideAgain = await click(request, { from: '/about', to, navigationId: 3 })
    const insideAgain = await click(request, { from: '/server-layout', to, navigationId: 4 })
    expect(cacheResult(outsideAgain)).toBe('HIT')
    expect(cacheResult(insideAgain)).toBe('HIT')
    expect(withoutNavigationIds(await outsideAgain.text())).toBe(outsideBody)
    expect(withoutNavigationIds(await insideAgain.text())).toBe(insideBody)
  })

  test('full pages and link clicks do not share a response', async ({ request }) => {
    const to = `/about${uniqueQuery()}`
    const headers = { accept: 'text/x-component' }
    const full = await (await request.get(to, { headers })).text()
    const clicked = await click(request, { from: '/', to, navigationId: 1 })
    expect(cacheResult(clicked)).toBe('MISS')
    expect(await clicked.text()).not.toBe(full)

    const fullAgain = await request.get(to, { headers })
    expect(cacheResult(fullAgain)).toBe('HIT')
    expect(await fullAgain.text()).toBe(full)
  })

  test('pages that read the request are never shared between visitors', async ({ request }) => {
    for (let navigationId = 1; navigationId <= 8; navigationId++) {
      const visitor = `visitor-${navigationId}`
      const response = await click(request, {
        from: '/',
        to: '/dynamic-echo',
        navigationId,
        headers: { 'x-echo': visitor, 'cookie': `session=${visitor}` },
      })
      expect(cacheResult(response)).not.toBe('HIT')
      expect(await response.text()).toContain(`"${visitor}"`)
    }
  })

  test('a page is rendered again when a layout it keeps reads the request', async ({ request }) => {
    const to = '/layout-reads-request/other'
    const renders = new Set<string | undefined>()
    for (const navigationId of [1, 2, 3]) {
      await request.get(to)
      const response = await click(request, { from: '/layout-reads-request', to, navigationId })
      expect(cacheResult(response)).not.toBe('HIT')
      renders.add(/render=[^;]+/.exec(await response.text())?.[0])
    }
    expect(renders.size).toBe(3)
    expect(renders).not.toContain(undefined)
  })

  test('a title that reads the request is never shared between visitors', async ({ request }) => {
    for (let navigationId = 1; navigationId <= 4; navigationId++) {
      const response = await click(request, {
        from: '/',
        to: '/metadata-visitor',
        navigationId,
        headers: { 'x-visitor': `visitor-${navigationId}` },
      })
      expect(cacheResult(response)).not.toBe('HIT')
      expect(decodeURIComponent(response.headers()['x-rari-metadata'])).toContain(
        `Hello visitor-${navigationId}"`,
      )
    }
  })

  test('a response cached for one host is not served to another', async ({ baseURL }) => {
    const to = `/about${uniqueQuery()}`
    const metadataFor = async (host: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const headers = { ...linkClickHeaders({ from: '/', navigationId: 1 }), host }
        get(`${baseURL}${to}`, { headers }, response => {
          response.resume()
          resolve(decodeURIComponent(String(response.headers['x-rari-metadata'])))
        }).on('error', reject)
      })

    expect(await metadataFor('attacker.example')).toContain('https://attacker.example/about')
    const visitor = await metadataFor('shop.example')
    expect(visitor).toContain('https://shop.example/about')
    expect(visitor).not.toContain('attacker.example')
  })

  test('a refresh that keeps no layouts is rendered again', async ({ request }) => {
    const to = `/about${uniqueQuery()}`
    for (const navigationId of [1, 2]) {
      const headers = { 'accept': 'text/x-component', 'rari-navigation-id': String(navigationId) }
      expect(cacheResult(await request.get(to, { headers }))).toBe('MISS')
      const samePage = await click(request, { from: '/about', to, navigationId })
      expect(cacheResult(samePage)).toBe('MISS')
    }
  })

  test('very long addresses keep a readable response', async ({ request }) => {
    const slug = `${randomUUID()}-${'long-'.repeat(300)}`
    const to = `/blog/${slug}`
    await click(request, { from: '/blog', to, navigationId: 1 })
    const cached = await click(request, { from: '/blog', to, navigationId: 4_000_000_000 })
    expect(cacheResult(cached)).toBe('HIT')

    const body = await cached.body()
    for (const row of body.toString().matchAll(/^[\da-f]+:T([\da-f]+),/gm)) {
      const start = row.index + row[0].length
      const end = start + Number.parseInt(row[1], 16)
      expect(body.subarray(end).toString()).toMatch(/^[\da-f]+:/)
    }
  })

  test('opening a cached page still remounts its template', async ({ page, request }) => {
    await click(request, { from: '/', to: '/about', navigationId: 1 })
    await page.goto('/')
    const template = page.getByTestId('root-template')
    await expect(template).toHaveAttribute('data-mount-count', /.+/)
    await template.evaluate(node => {
      node.setAttribute('data-before-click', '')
    })

    const answered = page.waitForResponse(
      response => 'rari-navigation-id' in response.request().headers(),
    )
    await page.click('a[href="/about"]')

    expect((await answered).headers()['x-cache']).toBe('HIT')
    await expect(page.getByTestId('about-template')).toBeVisible()
    await expect(template).not.toHaveAttribute('data-before-click')
  })
})
