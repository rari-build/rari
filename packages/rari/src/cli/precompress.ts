import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants, zstdCompress } from 'node:zlib'
import { isRecord } from '@/shared/utils/type-guards'

const COMPRESSIBLE_EXTENSIONS = new Set(['.css', '.js', '.json', '.mjs', '.svg', '.txt', '.wasm'])
const MIN_BYTES = 1024
const ZSTD_LEVEL = 19
const MAX_FILES_AT_ONCE = 2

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

export async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  const remaining = items.values()
  const work = async () => {
    // oxlint-disable-next-line no-await-in-loop
    for (const item of remaining) await run(item)
  }
  await Promise.all(Array.from({ length: limit }, work))
}

export async function precompressDirectory(directory: string): Promise<void> {
  const files = readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .map(file => join(directory, file))
    .filter(file => COMPRESSIBLE_EXTENSIONS.has(extname(file)))
    .filter(file => {
      const stats = statSync(file)
      return stats.isFile() && stats.size >= MIN_BYTES
    })
  await forEachLimited(files, MAX_FILES_AT_ONCE, precompressFile)
}

function findAssetsDirectory(imageConfigPath: string): string | null {
  const config: unknown = JSON.parse(readFileSync(imageConfigPath, 'utf8'))
  if (!isRecord(config)) return null
  const { outDir, assetsDir } = config
  if (typeof outDir !== 'string' || typeof assetsDir !== 'string') return null
  const distRoot = dirname(dirname(imageConfigPath))
  return join(distRoot, basename(outDir), assetsDir)
}

export async function precompressBuiltAssets(imageConfigPath: string): Promise<void> {
  const directory = findAssetsDirectory(imageConfigPath)
  if (directory != null && existsSync(directory)) await precompressDirectory(directory)
}
