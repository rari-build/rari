import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { brotliDecompressSync, zstdDecompressSync } from 'node:zlib'
import { forEachLimited, precompressBuiltAssets, precompressDirectory } from '@rari/cli/precompress'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

const SOURCE = 'export const answer = 42\n'.repeat(100)

let root = ''

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rari-precompress-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function write(file: string, content: string | Readonly<Uint8Array>): string {
  const full = path.join(root, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
  return full
}

describe('precompressDirectory', () => {
  it('writes a Brotli and a zstd copy next to each text file', async () => {
    const files = [write('main.js', SOURCE), write('server/page.css', SOURCE)]

    await precompressDirectory(root)

    for (const file of files) {
      expect(brotliDecompressSync(fs.readFileSync(`${file}.br`)).toString()).toBe(SOURCE)
      expect(zstdDecompressSync(fs.readFileSync(`${file}.zst`)).toString()).toBe(SOURCE)
      expect(fs.readFileSync(file, 'utf8')).toBe(SOURCE)
    }
  })

  it('leaves images, source maps and small files alone', async () => {
    write('photo.png', SOURCE)
    write('main.js.map', SOURCE)
    write('tiny.js', 'export {}\n')

    await precompressDirectory(root)

    expect(fs.readdirSync(root).sort()).toEqual(['main.js.map', 'photo.png', 'tiny.js'])
  })
})

describe('memory', () => {
  it('compresses only a few files at once', async () => {
    let running = 0
    let most = 0
    const files = Array.from({ length: 20 }, (_, index) => index)
    const done: number[] = []

    await forEachLimited(files, 4, async file => {
      running += 1
      most = Math.max(most, running)
      await new Promise(resolve => {
        setImmediate(resolve)
      })
      done.push(file)
      running -= 1
    })

    expect(most).toBe(4)
    expect(done.toSorted((a, b) => a - b)).toEqual(files)
  })
})

describe('precompressBuiltAssets', () => {
  it('finds the assets of a project in another folder than the command', async () => {
    const config = write(
      'app/dist/server/image.json',
      '{"outDir":"dist/client","assetsDir":"assets"}',
    )
    const file = write('app/dist/client/assets/main.js', SOURCE)

    await precompressBuiltAssets(config)

    expect(fs.existsSync(`${file}.br`)).toBe(true)
  })

  it('follows custom output folders', async () => {
    const config = write('dist/server/image.json', '{"outDir":"dist/web","assetsDir":"static/js"}')
    const file = write('dist/web/static/js/main.js', SOURCE)

    await precompressBuiltAssets(config)

    expect(fs.existsSync(`${file}.zst`)).toBe(true)
  })

  it('does nothing without an assets folder', async () => {
    const config = write('dist/server/image.json', '{"outDir":"dist/client","assetsDir":"assets"}')
    await precompressBuiltAssets(config)
    await precompressBuiltAssets(write('dist/server/image.json', '{}'))

    expect(fs.readdirSync(path.join(root, 'dist'))).toEqual(['server'])
  })
})
