import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { get } from 'node:http'
import path from 'node:path'
import { expect, test } from '@playwright/test'

const CLIENT_DIR = path.resolve(import.meta.dirname, '../fixtures/app/dist/client')

interface Reply {
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>
  readonly body: Buffer
}

async function request(url: string, acceptEncoding: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    get(url, { headers: { 'accept-encoding': acceptEncoding } }, response => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      response.on('end', () => {
        resolve({ headers: response.headers, body: Buffer.concat(chunks) })
      })
    }).on('error', reject)
  })
}

test.describe('Assets compressed at build time', () => {
  let script = ''

  test.beforeEach(async ({ request: api }) => {
    const html = await (await api.get('/')).text()
    script = /src="(\/assets\/main-[^"]+\.js)"/.exec(html)?.[1] ?? ''
    expect(script).not.toBe('')
  })

  for (const { accept, encoding, extension } of [
    { accept: 'gzip, deflate, br, zstd', encoding: 'br', extension: '.br' },
    { accept: 'gzip, deflate, zstd', encoding: 'zstd', extension: '.zst' },
  ]) {
    test(`a browser that accepts ${accept} gets the ${encoding} copy`, async ({ baseURL }) => {
      const reply = await request(`${baseURL}${script}`, accept)

      expect(reply.headers['content-encoding']).toBe(encoding)
      expect(reply.headers['content-type']).toBe('application/javascript')
      expect(reply.headers.vary).toContain('accept-encoding')
      expect(reply.body.equals(await readFile(path.join(CLIENT_DIR, script + extension)))).toBe(
        true,
      )
    })
  }

  test('a client without compression gets the original', async ({ baseURL }) => {
    const reply = await request(`${baseURL}${script}`, 'identity')

    expect(reply.headers['content-encoding']).toBeUndefined()
    expect(reply.body.equals(await readFile(path.join(CLIENT_DIR, script)))).toBe(true)
  })
})
