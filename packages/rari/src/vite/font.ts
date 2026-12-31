import type { Plugin } from 'vite-plus'
import { createRequire } from 'node:module'
import path from 'node:path'
import { addClientHeadExtraTag } from './client-head'

const FONT_VITE_ENTRY = '@rari/font/vite'

export const FONT_MOVED_MESSAGE =
  '`rari/font` has moved to the `@rari/font` package. Run `npm i @rari/font` and import from `@rari/font/local` or `@rari/font/google`.'

type CreateFontPlugin = (host: { readonly addClientHeadExtraTag: (tag: string) => void }) => Plugin

function isCreateFontPlugin(value: unknown): value is CreateFontPlugin {
  return typeof value === 'function'
}

const NOT_INSTALLED_CODES = new Set(['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'])

function isNotInstalled(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    NOT_INSTALLED_CODES.has(error.code) &&
    error.message.includes(FONT_VITE_ENTRY)
  )
}

export function requireFontEntry(
  bases: readonly string[],
  requireFrom: (base: string) => (id: string) => unknown = createRequire,
): unknown {
  for (const base of bases) {
    try {
      return requireFrom(base)(FONT_VITE_ENTRY)
    } catch (error) {
      if (!isNotInstalled(error)) throw error
    }
  }
  return undefined
}

export function loadFontPlugin(
  projectRoot: string,
  loadEntry: () => unknown = () =>
    requireFontEntry([import.meta.url, path.resolve(projectRoot, 'package.json')]),
): Plugin | null {
  const entry = loadEntry()
  if (entry === undefined) return null

  const create: unknown =
    typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'createFontPlugin') : undefined
  if (!isCreateFontPlugin(create)) {
    throw new TypeError(`\`${FONT_VITE_ENTRY}\` does not export createFontPlugin`)
  }

  return create({ addClientHeadExtraTag })
}

export function createMovedFontImportGuard(): Plugin {
  return {
    name: 'rari:font-moved',
    enforce: 'pre',
    resolveId: {
      filter: { id: /^rari\/font(?:\/|$)/ },
      handler(id) {
        if (id === 'rari/font' || id.startsWith('rari/font/')) this.error(FONT_MOVED_MESSAGE)
        return null
      },
    },
  }
}
