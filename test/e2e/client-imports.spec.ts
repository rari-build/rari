import { expect, test } from '@playwright/test'

test('files a client component reaches through other files work in the browser and on the server', async ({
  page,
}) => {
  await page.goto('/client-imports')
  await expect(page.getByTestId('server-letters')).toHaveText('4 letters')
  await expect(page.getByTestId('logo')).toHaveText('r')
  await page.waitForLoadState('networkidle')

  await page.getByRole('button', { name: 'Add a letter' }).click()
  await expect(page.getByTestId('logo')).toHaveText('r-a')
})
