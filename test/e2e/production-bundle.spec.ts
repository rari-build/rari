import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '@playwright/test'

const ASSETS_DIR = path.resolve(import.meta.dirname, '../fixtures/app/dist/client/assets')

test('the production JavaScript has no live-edit code', async () => {
  const scripts = (await readdir(ASSETS_DIR)).filter(name => name.endsWith('.js'))
  expect(scripts.length).toBeGreaterThan(0)

  const sources = await Promise.all(
    scripts.map(async name => ({
      name,
      code: await readFile(path.join(ASSETS_DIR, name), 'utf8'),
    })),
  )

  expect(sources.filter(({ code }) => /rari:hmr|_rari\/hmr|HMR/.test(code))).toEqual([])
})
