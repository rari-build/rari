import { createHash } from 'node:crypto'
import path from 'node:path'

export function contentHash(value: string | Readonly<NodeJS.ArrayBufferView>, length = 8): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length)
}

export function escapeXml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function normalizeAssetsDir(assetsDir: string | undefined, fallback = 'assets'): string {
  const normalized = (assetsDir ?? fallback).replace(/^\/+|\/+$/g, '')
  return normalized === '' ? fallback : normalized
}

export interface PluginPathsConfig {
  readonly root: string
  readonly build: {
    readonly outDir: string
    readonly assetsDir?: string
  }
}

export function resolvePluginPaths(config: PluginPathsConfig): {
  readonly projectRoot: string
  readonly outDir: string
  readonly assetsDir: string
} {
  return {
    projectRoot: config.root,
    outDir: path.resolve(config.root, config.build.outDir),
    assetsDir: normalizeAssetsDir(config.build.assetsDir),
  }
}

export function hashedAssetFileName(
  filePath: string,
  hash: string,
  assetsDir: string,
  options: { readonly defaultExt?: string; readonly sanitizeBase?: boolean } = {},
): string {
  const rawExt = path.extname(filePath)
  const lowered = rawExt.toLowerCase()
  const ext = lowered !== '' ? lowered : (options.defaultExt ?? '')
  let base = path.basename(filePath, rawExt)
  if (options.sanitizeBase) base = base.replaceAll(/[?#]/g, '_')
  return `${normalizeAssetsDir(assetsDir)}/${base}-${hash}${ext}`
}

export function publicAssetUrl(fileName: string): string {
  return `/${fileName.split(path.sep).join('/')}`
}
