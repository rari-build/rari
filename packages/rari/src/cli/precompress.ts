import { readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants, zstdCompress } from 'node:zlib'
import { isRecord } from '@/shared/utils/type-guards'

const COMPRESSIBLE_EXTENSIONS = new Set(['.css', '.js', '.json', '.mjs', '.svg', '.txt', '.wasm'])
const MIN_BYTES = 1024
const ZSTD_LEVEL = 19

const brotli = promisify(brotliCompress)
const zstd = promisify(zstdCompress)

const COMPRESSED_COPIES = [
  {
    extension: '.br',
    compress: async (content: Readonly<Uint8Array>) =>
      brotli(content, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: content.byteLength,
        },
      }),
  },
  {
    extension: '.zst',
    compress: async (content: Readonly<Uint8Array>) =>
      zstd(content, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } }),
  },
] as const

async function precompressFile(file: string): Promise<void> {
  const content = await readFile(file)
  await Promise.all(
    COMPRESSED_COPIES.map(async ({ extension, compress }) => {
      const compressed = await compress(content)
      if (compressed.byteLength < content.byteLength) await writeFile(file + extension, compressed)
    }),
  )
}

export async function precompressDirectory(directory: string): Promise<void> {
  const files = readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .map(file => join(directory, file))
    .filter(file => COMPRESSIBLE_EXTENSIONS.has(extname(file)))
    .filter(file => {
      const stats = statSync(file)
      return stats.isFile() && stats.size >= MIN_BYTES
    })
  await Promise.all(files.map(precompressFile))
}

export function findAssetsDirectory(packageRoot: string, imageConfigPath: string): string | null {
  const config: unknown = JSON.parse(readFileSync(imageConfigPath, 'utf8'))
  if (!isRecord(config)) return null
  const { outDir, assetsDir } = config
  if (typeof outDir !== 'string' || typeof assetsDir !== 'string') return null
  return resolve(packageRoot, outDir, assetsDir)
}
