import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { brotliDecompressSync, zstdDecompressSync } from 'node:zlib'
import { findAssetsDirectory, precompressDirectory } from '@rari/cli/precompress'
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

describe('findAssetsDirectory', () => {
  it('follows the output folders of the build', () => {
    const config = write('image.json', '{"outDir":"out/web","assetsDir":"static"}')
    expect(findAssetsDirectory(root, config)).toBe(path.join(root, 'out/web/static'))
  })

  it('finds nothing without them', () => {
    expect(findAssetsDirectory(root, write('image.json', '{}'))).toBeNull()
  })
})
