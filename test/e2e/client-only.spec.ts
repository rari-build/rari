import { expect, test } from '@playwright/test'

declare global {
  interface Window {
    throttledCommits?: number[]
  }
}

test.describe('Client-only components', () => {
  test('load before the first render, so React does not hold the content back', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const throttledCommits: number[] = []
      window.throttledCommits = throttledCommits
      const schedule = window.setTimeout.bind(window)
      Object.assign(window, {
        setTimeout: (handler: () => void, delay = 0, ...args: readonly unknown[]) => {
          if (delay > 200 && delay <= 300) throttledCommits.push(delay)
          return schedule(handler, delay, ...args)
        },
      })
    })

    await page.goto('/client-only')
    await expect(page.getByTestId('client-only')).toBeVisible()
    expect(await page.evaluate(() => window.throttledCommits)).toEqual([])
  })
})
