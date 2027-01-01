import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

async function expectAnswerReached(page: Page) {
  const answer = page.locator('#answer')
  await expect(page).toHaveURL(/\/in-page-links#answer$/)
  await expect(page.locator('details')).toHaveAttribute('open')
  await expect(answer).toBeInViewport()
  await expect(answer).toBeFocused()
  await expect(answer).toHaveCSS('outline-color', 'rgb(0, 128, 0)')
}

async function scrollPosition(page: Page): Promise<number> {
  return page.evaluate(() => Math.round(window.scrollY))
}

test.describe('Links to a section', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/in-page-links')
    await page.waitForLoadState('networkidle')
  })

  for (const name of ['Same page', 'Full path']) {
    test(`reach text inside a closed accordion: ${name}`, async ({ page }) => {
      await page.getByRole('link', { name, exact: true }).click()
      await expectAnswerReached(page)
    })
  }

  test('reach a section on another page', async ({ page }) => {
    await page.getByRole('link', { name: 'Elsewhere', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Elsewhere' })).toBeVisible()
    await page.getByRole('link', { name: 'To the answer' }).click()
    await expectAnswerReached(page)
  })

  for (const name of ['To the top', 'To a missing section']) {
    test(`start another page at its top: ${name}`, async ({ page }) => {
      await page.goto('/in-page-links/elsewhere')
      await page.waitForLoadState('networkidle')
      const link = page.getByRole('link', { name })
      await link.focus()
      expect(await scrollPosition(page)).toBeGreaterThan(0)
      await link.press('Enter')
      await expect(page).toHaveURL(/\/in-page-links#/)
      await expect.poll(async () => scrollPosition(page)).toBe(0)
    })
  }

  test('reach a named anchor on another page', async ({ page, browserName }) => {
    const browserRounding = browserName === 'firefox' ? 2 : 1
    await page.goto('/in-page-links/elsewhere')
    await page.waitForLoadState('networkidle')
    const link = page.getByRole('link', { name: 'To a named anchor' })
    await link.focus()
    await link.press('Enter')
    await expect(page).toHaveURL(/#named$/)
    await expect
      .poll(async () =>
        page.getByText('Named anchor').evaluate(element => {
          const visibleTop = window.visualViewport?.offsetTop ?? 0
          return Math.abs(Math.round(element.getBoundingClientRect().top - visibleTop))
        }),
      )
      .toBeLessThanOrEqual(browserRounding)
  })

  test('reach an id with encoded characters', async ({ page }) => {
    await page.getByRole('link', { name: 'Encoded' }).click()
    await expect(page.getByRole('heading', { name: 'Café' })).toBeFocused()
    await expect(page.getByRole('heading', { name: 'Café' })).toBeInViewport()
  })

  for (const fragment of ['#', '#top']) {
    test(`go to the top of the page: ${fragment}`, async ({ page }) => {
      const link = page.getByRole('link', { name: 'Back to top' })
      await link.evaluate((element, href) => {
        element.setAttribute('href', href)
      }, fragment)
      await link.focus()
      expect(await scrollPosition(page)).toBeGreaterThan(0)
      await link.press('Enter')
      await expect.poll(async () => scrollPosition(page)).toBe(0)
    })
  }

  test('add one history entry each, and keep the page', async ({ page }) => {
    const entries = await page.evaluate(() => {
      Object.assign(window, { samePage: true })
      return window.history.length
    })
    await page.getByRole('link', { name: 'Same page' }).click()
    await expect(page).toHaveURL(/#answer$/)
    expect(await page.evaluate(() => window.history.length)).toBe(entries + 1)

    await page.goBack()
    await expect(page).toHaveURL(/\/in-page-links$/)
    await expect.poll(async () => scrollPosition(page)).toBe(0)
    expect(await page.evaluate(() => 'samePage' in window)).toBe(true)
  })

  async function holdPages(page: Page): Promise<() => void> {
    let release = () => {}
    const released = new Promise<void>(resolve => {
      release = resolve
    })
    await page.route('**/in-page-links/elsewhere', async route => {
      await released
      await route.continue().catch(() => {})
    })
    return release
  }

  test('going back between sections drops a page that is still loading', async ({ page }) => {
    await page.getByRole('link', { name: 'Same page' }).click()
    await expect(page).toHaveURL(/#answer$/)
    const release = await holdPages(page)
    const requested = page.waitForRequest('**/in-page-links/elsewhere')
    await page.evaluate(() => {
      document.querySelector<HTMLAnchorElement>('a[href$="/elsewhere"]')?.click()
    })
    await requested
    await page.goBack()
    await expect(page).toHaveURL(/\/in-page-links$/)
    release()
    await page.waitForTimeout(500)
    await expect(page).toHaveURL(/\/in-page-links$/)
    await expect(page.getByRole('heading', { name: 'Elsewhere' })).toBeHidden()
  })

  for (const { name, path, settled } of [
    { name: 'with a loading screen', path: '/suspense-streaming', settled: 3500 },
    { name: 'without a loading screen', path: '/in-page-links/slow', settled: 2000 },
  ]) {
    test(`going back between sections keeps the page once the address has changed: ${name}`, async ({
      page,
    }) => {
      await page.getByRole('link', { name: 'Same page' }).click()
      await expect(page).toHaveURL(/#answer$/)
      await page.evaluate(href => {
        const link = document.querySelector<HTMLAnchorElement>('a[href$="/elsewhere"]')
        link?.setAttribute('href', href)
        link?.click()
      }, path)
      await page.waitForURL(`**${path}`, { waitUntil: 'commit' })
      await page.evaluate(() => {
        window.history.back()
      })
      await expect(page).toHaveURL(/\/in-page-links#answer$/)
      await expect(page.locator('#answer')).toBeAttached()
      await page.waitForTimeout(settled)
      await expect(page).toHaveURL(/\/in-page-links#answer$/)
      await expect(page.locator('#answer')).toBeAttached()

      await page.getByRole('link', { name: 'Encoded' }).click()
      await expect(page.getByRole('heading', { name: 'Café' })).toBeFocused()
    })
  }

  test('going back between sections keeps the layout of the page', async ({ page }) => {
    await page.goto('/server-layout')
    await page.waitForLoadState('networkidle')
    const main = page.locator('main')
    const before = (await main.textContent()) ?? ''
    expect(before).toContain('Server layout')

    await page.evaluate(async () => {
      const link = document.createElement('a')
      document.body.append(link)
      link.setAttribute('href', '#section')
      link.click()
      await new Promise<void>(resolve => {
        const pushState = window.history.pushState.bind(window.history)
        window.history.pushState = (...entry) => {
          pushState(...entry)
          window.history.back()
          resolve()
        }
        link.setAttribute('href', '/suspense-streaming')
        link.click()
      })
      link.remove()
    })
    await expect(page).toHaveURL(/\/server-layout#section$/)
    await expect(main).toHaveText(before)
    await page.waitForTimeout(3500)
    await expect(main).toHaveText(before)
  })

  test('following a section link keeps a page that is still loading', async ({ page }) => {
    const release = await holdPages(page)
    const requested = page.waitForRequest('**/in-page-links/elsewhere')
    await page.getByRole('link', { name: 'Elsewhere', exact: true }).click()
    await requested
    await page.getByRole('link', { name: 'Same page' }).click()
    await expect(page).toHaveURL(/#answer$/)
    release()
    await expect(page.getByRole('heading', { name: 'Elsewhere' })).toBeVisible()
    await expect(page).toHaveURL(/\/elsewhere$/)
  })

  test('do not fetch the page again, even with a trailing slash', async ({ page }) => {
    await page.goto('/in-page-links/')
    await page.waitForLoadState('networkidle')
    const requests: string[] = []
    page.on('request', request => {
      if (request.headers().accept === 'text/x-component') requests.push(request.url())
    })

    await page.getByRole('link', { name: 'Same page' }).click()
    await expect(page.locator('#answer')).toBeFocused()
    await page.goBack()
    await expect(page).not.toHaveURL(/#/)
    await page.waitForTimeout(300)
    expect(requests).toEqual([])
  })

  test('restore the reading position when coming back to a section', async ({ page }) => {
    await page.getByRole('link', { name: 'Same page' }).click()
    await expect(page).toHaveURL(/#answer$/)
    await page.waitForTimeout(700)
    await page.evaluate(() => {
      window.scrollTo(0, 1200)
      document.querySelector<HTMLAnchorElement>('a[href$="/elsewhere"]')?.click()
    })
    await expect(page.getByRole('heading', { name: 'Elsewhere' })).toBeVisible()

    await page.goBack()
    await expect(page).toHaveURL(/#answer$/)
    await page.waitForTimeout(700)
    expect(await scrollPosition(page)).toBe(1200)
  })

  test('restore the reading position when the focused section is out of view', async ({ page }) => {
    await page.getByRole('link', { name: 'Encoded' }).click()
    await expect(page.getByRole('heading', { name: 'Café' })).toBeFocused()
    await page.evaluate(() => {
      window.scrollTo(0, 300)
      document.querySelector<HTMLAnchorElement>('a[href$="/elsewhere"]')?.click()
    })
    await expect(page.getByRole('heading', { name: 'Elsewhere' })).toBeVisible()

    await page.goBack()
    await expect(page.getByRole('heading', { name: 'Café' })).toBeFocused()
    expect(await scrollPosition(page)).toBe(300)
  })
})
