import type { MetadataParams } from './metadata_head.ts'

type PageMetadata = Readonly<Record<string, unknown>>

type GenerateMetadataFn = (props: MetadataParams) => Promise<PageMetadata> | PageMetadata

interface ModuleWithMetadata {
  metadata?: PageMetadata
  generateMetadata?: GenerateMetadataFn
}

type MetadataKind = 'none' | 'static' | 'dynamic' | 'error'

interface ExtractedMetadata {
  readonly metadata: PageMetadata
  readonly kind: MetadataKind
}

interface CollectedMetadata {
  readonly metadata: PageMetadata[]
  readonly cacheable: boolean
  readonly dynamic: boolean
  readonly cacheTags: string[]
  readonly pageLife: { maxAge?: number; stale: number } | undefined
}

const FILE_URL_REGEX = /^file:\/\/.*\/app\//
const JS_EXTENSION_REGEX = /\.js$/

async function extractMetadataFrom(
  module: Readonly<ModuleWithMetadata>,
  params: Readonly<Record<string, string>>,
  searchParams: Readonly<Record<string, string>>,
): Promise<ExtractedMetadata> {
  if (typeof module.generateMetadata === 'function') {
    return { metadata: await module.generateMetadata({ params, searchParams }), kind: 'dynamic' }
  }
  if (module.metadata != null && typeof module.metadata === 'object')
    return { metadata: module.metadata, kind: 'static' }

  return { metadata: {}, kind: 'none' }
}

async function extractMetadata(
  modulePath: string,
  params: Readonly<Record<string, string>>,
  searchParams: Readonly<Record<string, string>>,
): Promise<ExtractedMetadata> {
  try {
    if (g['~rsc']?.modules !== undefined) {
      const moduleKey = modulePath.replace(FILE_URL_REGEX, 'app/').replace(JS_EXTENSION_REGEX, '')

      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const module = g['~rsc'].modules[moduleKey] as ModuleWithMetadata | undefined

      if (module) {
        const extracted = await extractMetadataFrom(module, params, searchParams)
        if (extracted.kind !== 'none') return extracted
      }
    }

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const module = (await import(modulePath)) as ModuleWithMetadata

    return await extractMetadataFrom(module, params, searchParams)
  } catch (error) {
    console.error(`Failed to extract metadata from ${modulePath}:`, error)
    return { metadata: {}, kind: 'error' }
  }
}

async function collectDetailed(
  layoutPaths: readonly string[],
  pagePath: string,
  params: Readonly<Record<string, string>>,
  searchParams: Readonly<Record<string, string>>,
): Promise<CollectedMetadata> {
  const rari = g['~rari']
  rari?.startRenderCache?.()
  const extracted: ExtractedMetadata[] = []
  for (const layoutPath of layoutPaths)
    extracted.push(await extractMetadata(layoutPath, params, searchParams))
  extracted.push(await extractMetadata(pagePath, params, searchParams))

  return {
    metadata: extracted.map(item => item.metadata),
    cacheable: extracted.every(item => item.kind === 'none' || item.kind === 'static'),
    dynamic: (rari?.useCacheDynamicDepth ?? 0) > 0,
    cacheTags: [...(rari?.pageCacheTags ?? [])],
    pageLife: rari?.pageLife?.(),
  }
}

async function collect(
  layoutPaths: readonly string[],
  pagePath: string,
  params: Readonly<Record<string, string>>,
  searchParams: Readonly<Record<string, string>>,
): Promise<PageMetadata[]> {
  return (await collectDetailed(layoutPaths, pagePath, params, searchParams)).metadata
}

;(g['~rari'] ??= {}).metadataCollector = {
  collect,
  collectDetailed,
}
