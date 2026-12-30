import type { IncomingHttpHeaders } from 'node:http'
import { Buffer } from 'node:buffer'
import { get } from 'node:http'
import { expect, test } from '@playwright/test'

interface Reply {
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

async function requestAs(url: string, host: string, accept: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    get(url, { headers: { host, accept } }, response => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      response.on('end', () => {
        resolve({ headers: response.headers, body: Buffer.concat(chunks).toString() })
      })
    }).on('error', reject)
  })
}

test.describe('Host header', () => {
  test('a page cached for one host is not served to another', async ({ baseURL }) => {
    const url = `${baseURL}/about?host-header=html`
    const attacker = await requestAs(url, 'attacker.example', 'text/html')
    expect(attacker.body).toContain('https://attacker.example/about')

    const visitor = await requestAs(url, 'shop.example', 'text/html')
    expect(visitor.body).toContain('https://shop.example/about')
    expect(visitor.body).not.toContain('attacker.example')

    const repeat = await requestAs(url, 'shop.example', 'text/html')
    expect(repeat.headers['x-cache']).toBe('HIT')
    expect(repeat.body).toBe(visitor.body)
  })

  test('navigation data cached for one host is not served to another', async ({ baseURL }) => {
    const url = `${baseURL}/about?host-header=rsc`
    await requestAs(url, 'attacker.example', 'text/x-component')
    const visitor = await requestAs(url, 'shop.example', 'text/x-component')
    const metadata = decodeURIComponent(String(visitor.headers['x-rari-metadata']))

    expect(metadata).toContain('https://shop.example/about')
    expect(metadata + visitor.body).not.toContain('attacker.example')
  })
})
