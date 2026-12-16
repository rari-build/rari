import { expect, test } from '@playwright/test'
import { gotoInteractive } from './shared/helpers'

test.describe('Nested layouts', () => {
  test('a server layout stays in place when navigating between its pages', async ({ page }) => {
    await gotoInteractive(page, `/server-layout`)
    const layout = page.getByTestId('server-layout')
    await layout.evaluate(element => {
      element.setAttribute('data-kept', '')
    })

    for (const [link, title] of [
      ['to-other', 'Second'],
      ['to-first', 'First'],
      ['to-other', 'Second'],
    ]) {
      await page.getByTestId(link).click()
      await expect(layout.getByTestId('server-layout-page')).toHaveText(title)
      await expect(layout).toHaveAttribute('data-kept', '')
    }
  })

  test('route group layouts follow client navigation', async ({ page }) => {
    const auth = page.getByTestId('auth-group-banner')
    const flow = page.getByTestId('flow-group-banner')
    await gotoInteractive(page, `/login`)

    for (const [path, authCount, flowCount] of [
      ['/signup', 1, 0],
      ['/forgot', 1, 1],
      ['/login', 1, 0],
      ['/about', 0, 0],
      ['/forgot', 1, 1],
    ] as const) {
      await page.evaluate(href => {
        Reflect.set(window, 'sameDocument', true)
        const link = document.createElement('a')
        link.href = href
        document.body.append(link)
        link.click()
      }, path)
      await page.waitForURL(`**${path}`)
      await expect(flow).toHaveCount(flowCount)
      await expect(auth).toHaveCount(authCount)
      expect(await page.evaluate(() => Reflect.get(window, 'sameDocument') === true)).toBe(true)
    }
  })

  test('a client layout keeps its state when navigating between its pages', async ({
    page,
    request,
  }) => {
    expect(await (await request.get(`/client-layout`)).text()).toContain(
      'data-testid="client-layout-page"',
    )
    await gotoInteractive(page, `/client-layout`)
    const button = page.getByTestId('client-layout-button')
    await button.click()
    await expect(button).toHaveText('Layout 1')

    await page.getByTestId('to-other').click()
    await expect(page.getByTestId('client-layout-page')).toHaveText('Second')
    await expect(button).toHaveText('Layout 1')
    await page.getByTestId('to-first').click()
    await expect(page.getByTestId('client-layout-page')).toHaveText('First')
    await expect(button).toHaveText('Layout 1')
  })
})
