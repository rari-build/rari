import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

const START = '/in-page-links'
const ELSEWHERE = '/in-page-links/elsewhere'

async function open(page: Page, path = START) {
  await page.goto(path)
  await page.waitForFunction(() => Reflect.get(globalThis, '__rari_client_ready') === true)
  await page.evaluate(() => {
    Object.assign(window, { samePage: true })
  })
}

async function pageWasKept(page: Page): Promise<boolean> {
  return page.evaluate(() => 'samePage' in window)
}

async function historyLength(page: Page): Promise<number> {
  return page.evaluate(() => window.history.length)
}

async function addLink(page: Page, attributes: Readonly<Record<string, string>>) {
  await page.evaluate(entries => {
    const link = document.createElement('a')
    for (const [name, value] of Object.entries(entries)) link.setAttribute(name, value)
    link.textContent = 'Added link'
    link.style.cssText = 'position:fixed;top:0;left:0;z-index:9999'
    document.body.append(link)
  }, attributes)
  return page.getByText('Added link')
}

async function holdPage(page: Page, path: string) {
  let release = () => {}
  const released = new Promise<void>(resolve => {
    release = resolve
  })
  let requests = 0
  await page.route(`**${path}`, async route => {
    requests += 1
    await released
    await route.continue().catch(() => {})
  })
  return { release, requests: () => requests }
}

const heading = (page: Page) => page.getByRole('heading', { name: 'Elsewhere' })

test.describe('Following links', () => {
  test('keeps the address until the next page is ready', async ({ page }) => {
    await open(page)
    const held = await holdPage(page, ELSEWHERE)
    const requested = page.waitForRequest(`**${ELSEWHERE}`)
    await page.getByRole('link', { name: 'Elsewhere', exact: true }).click()
    await requested
    await expect(page).toHaveURL(new RegExp(`${START}$`))

    held.release()
    await expect(heading(page)).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`${ELSEWHERE}$`))
    expect(await pageWasKept(page)).toBe(true)
  })

  test('asks for a page once when its link is clicked twice', async ({ page }) => {
    await open(page)
    const entries = await historyLength(page)
    const held = await holdPage(page, ELSEWHERE)
    await page.getByRole('link', { name: 'Elsewhere', exact: true }).dblclick()
    await page.waitForTimeout(300)
    held.release()

    await expect(heading(page)).toBeVisible()
    expect(held.requests()).toBe(1)
    expect(await historyLength(page)).toBe(entries + 1)
  })

  test('shows the page of the last link that was clicked', async ({ page }) => {
    await open(page)
    const entries = await historyLength(page)
    const held = await holdPage(page, ELSEWHERE)
    await page.evaluate(() => {
      const link = document.querySelector<HTMLAnchorElement>('a[href$="/elsewhere"]')
      link?.click()
      link?.setAttribute('href', '/about')
      link?.click()
    })
    await expect(page).toHaveURL(/\/about$/)
    held.release()
    await page.waitForTimeout(300)

    await expect(page).toHaveURL(/\/about$/)
    await expect(heading(page)).toBeHidden()
    expect(await historyLength(page)).toBe(entries + 1)
    expect(await pageWasKept(page)).toBe(true)
  })

  test('returns to the first page when its link is clicked before the next one appears', async ({
    page,
  }) => {
    await open(page)
    await page.evaluate(async () => {
      const link = document.createElement('a')
      document.body.append(link)
      link.setAttribute('href', '/suspense-streaming')
      link.click()
      await new Promise<void>(resolve => {
        const check = () => {
          if (window.location.pathname === '/suspense-streaming') resolve()
          else setTimeout(check, 0)
        }
        check()
      })
      link.setAttribute('href', '/in-page-links')
      link.click()
      link.remove()
    })
    await expect(page).toHaveURL(new RegExp(`${START}$`))
    await page.waitForTimeout(3500)
    await expect(page).toHaveURL(new RegExp(`${START}$`))
    await expect(page.locator('#answer')).toBeAttached()
    expect(await pageWasKept(page)).toBe(true)
  })

  test('leaves the click to a handler that prevents it', async ({ page }) => {
    await open(page)
    const link = await addLink(page, { href: '/about' })
    await link.evaluate(element => {
      window.addEventListener(
        'click',
        event => {
          if (event.target === element) event.preventDefault()
        },
        { capture: true },
      )
    })
    await link.click()
    await page.waitForTimeout(500)
    await expect(page).toHaveURL(new RegExp(`${START}$`))
  })

  test('downloads a file instead of showing it', async ({ page }) => {
    await open(page)
    const link = await addLink(page, { href: '/about', download: 'about.html' })
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
    expect(download.suggestedFilename()).toBe('about.html')
    await expect(page).toHaveURL(new RegExp(`${START}$`))
  })

  test('opens a new tab when the link asks for one', async ({ page, context }) => {
    await open(page)
    const link = await addLink(page, { href: '/about', target: '_blank' })
    const [opened] = await Promise.all([context.waitForEvent('page'), link.click()])
    await expect(opened).toHaveURL(/\/about$/)
    await expect(page).toHaveURL(new RegExp(`${START}$`))
  })

  test('stays on the page when the next one cannot be loaded', async ({ page }) => {
    await open(page)
    const entries = await historyLength(page)
    await page.route(`**${ELSEWHERE}`, async route => route.abort())
    await page.getByRole('link', { name: 'Elsewhere', exact: true }).click()
    await page.waitForTimeout(500)

    await expect(page).toHaveURL(new RegExp(`${START}$`))
    expect(await historyLength(page)).toBe(entries)
    expect(await pageWasKept(page)).toBe(true)
  })

  test('loads the page normally when a script or form changes the address', async ({ page }) => {
    await open(page)
    await page.evaluate(() => {
      window.location.href = '/about'
    })
    await page.waitForURL('**/about')
    await expect.poll(async () => pageWasKept(page)).toBe(false)

    await open(page)
    await page.evaluate(() => {
      const form = document.createElement('form')
      form.action = '/about'
      form.innerHTML = '<input name="q" value="rari"><button>Send</button>'
      document.body.append(form)
      form.querySelector('button')?.click()
    })
    await page.waitForURL('**/about?q=rari')
    await expect.poll(async () => pageWasKept(page)).toBe(false)
  })

  test('leaves addresses set by the app alone', async ({ page }) => {
    await open(page)
    const held = await holdPage(page, '/in-page-links?tab=two')
    await page.evaluate(() => {
      window.history.pushState({ mine: true }, '', '?tab=two')
    })
    await page.waitForTimeout(300)
    expect(held.requests()).toBe(0)
    expect(await page.evaluate(() => window.history.state as unknown)).toEqual({ mine: true })
  })
})

test.describe('Going back and forward', () => {
  async function leaveFrom(page: Page, position: number) {
    await page.evaluate(top => {
      window.scrollTo(0, top)
      document.querySelector<HTMLAnchorElement>('a[href$="/elsewhere"]')?.click()
    }, position)
    await expect(heading(page)).toBeVisible()
  }

  test('returns to the same place on the page', async ({ page }) => {
    await open(page)
    await leaveFrom(page, 1200)
    await expect.poll(async () => page.evaluate(() => window.scrollY)).toBe(0)

    await page.goBack()
    await expect(page.locator('#answer')).toBeAttached()
    await expect.poll(async () => page.evaluate(() => Math.round(window.scrollY))).toBe(1200)
    await page.goForward()
    await expect(heading(page)).toBeVisible()
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)
    expect(await pageWasKept(page)).toBe(true)
  })

  test('remembers each visit to the same page separately', async ({ page }) => {
    await open(page)
    await leaveFrom(page, 400)
    const link = page.getByRole('link', { name: 'To the top' })
    await link.focus()
    await link.press('Enter')
    await expect(page.locator('#answer')).toBeAttached()
    await leaveFrom(page, 1500)

    await page.goBack()
    await expect.poll(async () => page.evaluate(() => Math.round(window.scrollY))).toBe(1500)
    await page.goBack()
    await expect(heading(page)).toBeVisible()
    await page.goBack()
    await expect.poll(async () => page.evaluate(() => Math.round(window.scrollY))).toBe(400)
  })

  async function holdNextPageOffScreen(page: Page, path: string) {
    await page.evaluate(async href => {
      const startViewTransition = document.startViewTransition.bind(document)
      await new Promise<void>(resolve => {
        document.startViewTransition = options => {
          const update = typeof options === 'function' ? options : options?.update
          resolve()
          return startViewTransition(async () => {
            const held = Promise.withResolvers<undefined>()
            window.addEventListener('show-next-page', () => {
              held.resolve(undefined)
            })
            document.documentElement.dataset.held = ''
            await held.promise
            await update?.()
          })
        }
        const link = document.createElement('a')
        link.href = href
        document.body.append(link)
        link.click()
        link.remove()
      })
      document.startViewTransition = startViewTransition
    }, path)
    await page.waitForFunction(() => document.documentElement.dataset.held === '')
    await expect(page).toHaveURL(new RegExp(`${path}$`))
  }

  async function showNextPage(page: Page) {
    await page.evaluate(() => {
      window.dispatchEvent(new Event('show-next-page'))
    })
  }

  test('returns to the same place when the next page had not appeared yet', async ({ page }) => {
    await open(page)
    await page.evaluate(() => {
      window.scrollTo(0, 1200)
    })
    await holdNextPageOffScreen(page, '/about')
    await page.evaluate(() => {
      window.history.back()
    })
    await expect(page).toHaveURL(new RegExp(`${START}$`))
    await showNextPage(page)
    await page.waitForTimeout(500)

    await expect(page.locator('#answer')).toBeAttached()
    await expect.poll(async () => page.evaluate(() => Math.round(window.scrollY))).toBe(1200)
  })

  test('reaches an earlier page while the next one is still appearing', async ({ page }) => {
    await open(page, '/blog')
    await page.evaluate(() => {
      const link = document.createElement('a')
      link.href = '/in-page-links'
      document.body.append(link)
      link.click()
      link.remove()
    })
    await expect(page.locator('#answer')).toBeAttached()
    await holdNextPageOffScreen(page, '/about')
    await page.evaluate(() => {
      window.history.go(-2)
    })
    await expect(page).toHaveURL(/\/blog$/)
    await showNextPage(page)
    await expect(page.locator('a[href="/blog/hello-world"]').first()).toBeVisible({ timeout: 2500 })
    await expect(page).toHaveURL(/\/blog$/)
  })

  test('works after the page was reloaded', async ({ page }) => {
    await open(page)
    await leaveFrom(page, 0)
    await page.reload()
    await page.waitForLoadState('networkidle')
    await page.goBack()
    await expect(page).toHaveURL(new RegExp(`${START}$`))
    await expect(page.locator('#answer')).toBeAttached()
  })

  test('drops a page that is still loading', async ({ page }) => {
    await open(page, '/about')
    await page.evaluate(() => {
      const link = document.createElement('a')
      link.href = '/in-page-links'
      document.body.append(link)
      link.click()
      link.remove()
    })
    await expect(page.locator('#answer')).toBeAttached()
    const held = await holdPage(page, ELSEWHERE)
    const requested = page.waitForRequest(`**${ELSEWHERE}`)
    await page.getByRole('link', { name: 'Elsewhere', exact: true }).click()
    await requested
    await page.evaluate(() => {
      window.history.back()
    })
    await expect(page).toHaveURL(/\/about$/)
    await expect(page.locator('#answer')).toBeHidden()
    held.release()
    await page.waitForTimeout(400)
    await expect(page).toHaveURL(/\/about$/)
    await expect(heading(page)).toBeHidden()
  })
})

test('links load pages normally in a browser without the Navigation API', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'navigation')
  })
  await open(page)
  expect(await page.evaluate(() => 'navigation' in window)).toBe(false)
  await page.getByRole('link', { name: 'Elsewhere', exact: true }).click()
  await expect(heading(page)).toBeVisible()
  expect(await pageWasKept(page)).toBe(false)

  await page.goBack()
  await expect(page.locator('#answer')).toBeAttached()
  await expect(page).toHaveURL(new RegExp(`${START}$`))
})
