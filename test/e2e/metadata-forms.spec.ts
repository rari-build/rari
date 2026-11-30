import { expect, test } from '@playwright/test'

test.describe('Metadata forms', () => {
  test('renders shorthand and newly supported metadata fields', async ({ request }) => {
    const html = await (await request.get('/metadata-forms')).text()

    expect(html).toContain('>Metadata forms</title>')
    expect(html).toContain('name="description" content="Every form the Metadata type allows"')
    expect(html).toContain('name="keywords" content="alpha, beta"')
    expect(html).toContain(
      'name="robots" content="noindex, follow, noarchive, nosnippet, noimageindex"',
    )
    expect(html).toContain(
      'name="viewport" content="width=device-width, initial-scale=1, maximum-scale=2"',
    )
    expect(html).toContain('property="og:locale" content="en_US"')
    expect(html).toContain('rel="shortcut icon" href="/favicon-shortcut.ico"')
  })

  test('emits a robots string as-is', async ({ request }) => {
    const html = await (await request.get('/metadata-forms/robots-string')).text()

    expect(html).toContain('>Robots string</title>')
    expect(html).toContain('name="robots" content="noindex, nofollow"')
  })
})
