import type { Page } from '@playwright/test'
import process from 'node:process'

type RariRuntimeWindow = Window & {
  '~rari'?: unknown
  '__rari_client_ready'?: boolean
}

export function getRariLogPath(): string {
  return (
    process.env.RARI_LOG_FILE ??
    `${process.env.TMPDIR ?? process.env.TEMP ?? process.env.TMP ?? '/tmp'}/rari-web.log`
  )
}

export async function waitForRariRuntime(page: Page, timeoutMs?: number): Promise<void> {
  await page.waitForFunction(() => (window as RariRuntimeWindow).__rari_client_ready === true, {
    timeout: timeoutMs,
  })
}

export async function gotoInteractive(page: Page, path: string): Promise<void> {
  await page.goto(path)
  await waitForRariRuntime(page)
}

export async function hasRariRuntime(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    return typeof (window as RariRuntimeWindow)['~rari'] !== 'undefined'
  })
}
