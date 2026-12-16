import { expect, test } from '@playwright/test'
import { gotoInteractive } from './shared/helpers'

test.describe('Error Handling', () => {
  test.describe('Error Boundaries', () => {
    test('should catch component errors with error boundary', async ({ page }) => {
      await gotoInteractive(page, `/error-test`)

      await expect(page.locator('[data-testid="error-test-page"]')).toBeVisible()

      await page.click('[data-testid="trigger-error-button"]')

      await expect(page.locator('[data-testid="error-boundary"]')).toBeVisible()
      await expect(page.locator('[data-testid="error-message"]')).toContainText(
        'Test error from component',
      )
    })

    test('should allow error recovery with reset button', async ({ page }) => {
      await gotoInteractive(page, `/error-test`)

      await page.click('[data-testid="trigger-error-button"]')
      await expect(page.locator('[data-testid="error-boundary"]')).toBeVisible()

      await page.click('[data-testid="reset-button"]')

      await expect(page.locator('[data-testid="error-boundary"]')).toBeHidden()
    })

    test('should display error message in error boundary', async ({ page }) => {
      await gotoInteractive(page, `/error-test`)

      await page.click('[data-testid="trigger-error-button"]')

      const errorMessage = page.locator('[data-testid="error-message"]')
      await expect(errorMessage).toBeVisible()
      await expect(errorMessage).toHaveText('Test error from component')
    })
  })

  test.describe('Layout Error Boundaries', () => {
    test('should catch layout errors', async ({ page }) => {
      await gotoInteractive(page, `/error-layout`)

      await expect(page.locator('[data-testid="error-layout"]')).toBeVisible()
      await expect(page.locator('[data-testid="error-layout-page"]')).toBeVisible()

      await page.click('[data-testid="trigger-layout-error-button"]')

      await expect(page.locator('[data-testid="layout-error-boundary"]')).toBeVisible()
      await expect(page.locator('[data-testid="layout-error-message"]')).toContainText(
        'Test error from layout',
      )
    })

    test('should allow layout error recovery', async ({ page }) => {
      await gotoInteractive(page, `/error-layout`)

      await page.click('[data-testid="trigger-layout-error-button"]')
      await expect(page.locator('[data-testid="layout-error-boundary"]')).toBeVisible()

      await page.click('[data-testid="layout-reset-button"]')

      await expect(page.locator('[data-testid="layout-error-boundary"]')).toBeHidden()
    })
  })

  test.describe('Nested Error Boundaries', () => {
    test('should catch errors in nested routes', async ({ page }) => {
      await gotoInteractive(page, `/nested-error/child`)

      await expect(page.locator('[data-testid="nested-error-child-page"]')).toBeVisible()

      await page.click('[data-testid="trigger-nested-error-button"]')

      await expect(page.locator('[data-testid="nested-error-boundary"]')).toBeVisible()
      await expect(page.locator('[data-testid="nested-error-message"]')).toContainText(
        'Error from nested child page',
      )
    })

    test('should isolate errors to nearest error boundary', async ({ page }) => {
      await gotoInteractive(page, `/nested-error/child`)

      await page.click('[data-testid="trigger-nested-error-button"]')

      await expect(page.locator('[data-testid="nested-error-boundary"]')).toBeVisible()

      const parentLink = page.locator('a[href="/nested-error"]')
      await expect(parentLink).not.toBeVisible()
    })

    test('should allow nested error recovery', async ({ page }) => {
      await gotoInteractive(page, `/nested-error/child`)

      await page.click('[data-testid="trigger-nested-error-button"]')
      await expect(page.locator('[data-testid="nested-error-boundary"]')).toBeVisible()

      await page.click('[data-testid="nested-reset-button"]')

      await expect(page.locator('[data-testid="nested-error-boundary"]')).toBeHidden()
    })
  })

  test.describe('404 Not Found', () => {
    test('should show custom 404 page for non-existent routes', async ({ page }) => {
      await page.goto(`/this-page-does-not-exist`)

      await expect(page.locator('[data-testid="not-found-page"]')).toBeVisible()
      await expect(page.locator('h1')).toContainText('404')
    })

    test('should have working home link on 404 page', async ({ page }) => {
      await page.goto(`/non-existent-route`)

      await expect(page.locator('[data-testid="not-found-page"]')).toBeVisible()

      await page.click('a[href="/"]')

      await page.waitForURL(`/`)
      await expect(page.locator('h1')).toContainText('Test App Home')
    })

    test('should return 404 status for non-existent routes', async ({ request }) => {
      const response = await request.get(`/definitely-does-not-exist`)
      expect(response.status()).toBe(404)
    })

    test('should render not-found UI when a page calls notFound()', async ({ page, request }) => {
      const headers = {
        Cookie: `rari-action-form-state=${Buffer.from('{}').toString('base64')}`,
      }
      const first = await request.get(`/not-found-trigger`, { headers })
      expect(first.status()).toBe(404)

      const second = await request.get(`/not-found-trigger`, { headers })
      expect(second.status()).toBe(404)

      await page.goto(`/not-found-trigger`)
      await expect(page.locator('[data-testid="not-found-page"]')).toBeVisible()
      await expect(page.locator('[data-testid="site-nav"], nav, a[href="/"]').first()).toBeVisible()
    })

    test('should keep returning 404 when getData reports notFound on a parameterized page', async ({
      request,
    }) => {
      for (let i = 0; i < 3; i++) {
        const found = await request.get(`/data-not-found/present`)
        expect(found.status()).toBe(200)
        expect(await found.text()).toContain('>Data not found fixture</title>')

        const missing = await request.get(`/data-not-found/missing`)
        expect(missing.status()).toBe(404)
      }
    })

    for (const path of ['/not-found-trigger', '/suspense-no-loading-not-found']) {
      test(`should render not-found UI on client navigation to ${path}`, async ({ page }) => {
        await gotoInteractive(page, `/about`)
        const response = page.waitForResponse(
          candidate =>
            candidate.url().includes(path) &&
            (candidate.headers()['content-type'] ?? '').includes('text/x-component'),
        )
        await page.evaluate(href => {
          const link = document.createElement('a')
          link.href = href
          document.body.append(link)
          link.click()
        }, path)

        expect((await response).status()).toBe(404)
        await expect(page.getByTestId('not-found-page')).toBeVisible()
        await expect(page.getByText('Error loading content')).toHaveCount(0)
      })
    }

    test('should render not-found UI when an action removes the current page', async ({ page }) => {
      await gotoInteractive(page, `/not-found-after-action`)
      await page.getByTestId('remove-post').click()
      await expect(page.getByTestId('not-found-page')).toBeVisible()
      await expect(page.getByText('Error loading content')).toHaveCount(0)

      await page.reload()
      await expect(page.getByTestId('not-found-page')).toBeVisible()
    })

    test.describe('behind loading.tsx', () => {
      for (const slug of ['missing', 'missing-part']) {
        test(`should render the nearest not-found UI for ${slug}`, async ({ page, request }) => {
          const html = await (await request.get(`/not-found-loading/${slug}`)).text()
          expect(html).toContain('<meta name="robots" content="noindex">')

          await page.goto(`/not-found-loading/${slug}`)
          await expect(page.getByTestId('post-not-found')).toBeVisible()
          await expect(page.getByTestId('site-nav')).toBeVisible()
          await expect(page.getByTestId('not-found-loading')).toHaveCount(0)
          await expect(page.getByText('Error loading content')).toHaveCount(0)
        })
      }

      test('should show and leave the not-found UI during client navigation', async ({ page }) => {
        await gotoInteractive(page, `/not-found-loading/present`)
        await page.evaluate(() => {
          Reflect.set(window, 'sameDocument', true)
        })

        for (let i = 0; i < 2; i++) {
          await page.getByTestId('to-missing').click()
          await expect(page.getByTestId('post-not-found')).toBeVisible()
          await page.getByTestId('to-present').click()
          await expect(page.getByTestId('post-title')).toHaveText('present')
          await expect(page.getByTestId('post-not-found')).toHaveCount(0)
        }

        expect(await page.evaluate(() => Reflect.get(window, 'sameDocument') === true)).toBe(true)
      })

      test('should leave other errors to the error boundary', async ({ page }) => {
        await page.goto(`/not-found-loading/broken`)
        await expect(page.getByText('Error loading content').first()).toBeVisible()
        await expect(page.getByTestId('post-not-found')).toHaveCount(0)
      })
    })

    test.describe("with 'use client' route files", () => {
      test('should render an interactive not-found component', async ({ page, request }) => {
        for (const [path, status] of [
          ['/not-found-loading-client/missing', 200],
          ['/not-found-loading-client', 404],
        ] as const) {
          expect((await request.get(path)).status()).toBe(status)
          await gotoInteractive(page, path)
          await page.getByTestId('client-not-found').click()
          await expect(page.getByTestId('client-not-found')).toHaveText('Not found 1')
        }
      })

      test('should render an interactive template', async ({ page, request }) => {
        expect(await (await request.get(`/client-template`)).text()).toContain(
          'data-testid="client-template-page"',
        )
        await gotoInteractive(page, `/client-template`)
        await page.getByTestId('client-template-button').click()
        await expect(page.getByTestId('client-template-button')).toHaveText('Template 1')
      })

      test('should server-render the loading component', async ({ request }) => {
        const html = await (await request.get(`/not-found-loading-client/present`)).text()
        expect(html).toContain('data-testid="client-loading"')
        expect(html).toContain('data-testid="server-page"')
      })

      test('should render an interactive page on load and client navigation', async ({
        page,
        request,
      }) => {
        const path = `/not-found-loading-client/interactive`
        expect(await (await request.get(`${path}?from=url`)).text()).toContain(
          'data-testid="client-page"',
        )
        await gotoInteractive(page, `${path}?from=url`)
        await page.getByTestId('client-page').click()
        await expect(page.getByTestId('client-page')).toHaveText('Page url 1')

        await gotoInteractive(page, `/not-found-loading-client/present`)
        await page.getByTestId('to-interactive').click()
        await page.getByTestId('client-page').click()
        await expect(page.getByTestId('client-page')).toHaveText('Page none 1')
      })
    })

    test('should show 404 for deeply nested non-existent routes', async ({ page }) => {
      await page.goto(`/a/b/c/d/e/f/non-existent`)

      await expect(page.locator('[data-testid="not-found-page"]')).toBeVisible()
    })
  })

  test.describe('Error Propagation', () => {
    test('should not affect other routes after error', async ({ page }) => {
      await gotoInteractive(page, `/error-test`)
      await page.click('[data-testid="trigger-error-button"]')
      await expect(page.locator('[data-testid="error-boundary"]')).toBeVisible()

      await page.goto(`/`)

      await expect(page.locator('h1')).toContainText('Test App Home')
    })

    test('should handle navigation from error state', async ({ page }) => {
      await gotoInteractive(page, `/error-test`)
      await page.click('[data-testid="trigger-error-button"]')
      await expect(page.locator('[data-testid="error-boundary"]')).toBeVisible()

      await page.goto(`/about`)

      await expect(page.locator('h1')).toContainText('About')
    })
  })

  test.describe('Error Boundary Rendering', () => {
    test('should render error boundary UI correctly', async ({ page }) => {
      await gotoInteractive(page, `/error-test`)
      await page.click('[data-testid="trigger-error-button"]')

      const errorBoundary = page.locator('[data-testid="error-boundary"]')
      await expect(errorBoundary).toBeVisible()

      await expect(errorBoundary.locator('h2')).toContainText('Something went wrong')
      await expect(errorBoundary.locator('button')).toBeVisible()
    })

    test('should render layout error boundary UI correctly', async ({ page }) => {
      await gotoInteractive(page, `/error-layout`)
      await page.click('[data-testid="trigger-layout-error-button"]')

      const layoutErrorBoundary = page.locator('[data-testid="layout-error-boundary"]')
      await expect(layoutErrorBoundary).toBeVisible()

      await expect(layoutErrorBoundary.locator('h2')).toContainText('Layout Error Caught')
      await expect(layoutErrorBoundary.locator('button')).toBeVisible()
    })
  })
})
