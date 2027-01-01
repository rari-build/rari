import type { IncomingMessage } from 'node:http'
import type {
  BuildEnvironmentOptions,
  Connect,
  CSSModulesOptions,
  Plugin,
  ProxyOptions,
  UserConfig,
  ViteDevServer,
} from 'vite-plus'
import type { ExportBinding, ModuleAnalysis } from './analysis/directives'
import type { MdxPluginOptions } from './mdx/registry'
import type { RariPlugin } from './plugin/types'
import type { ServerBuildOptions } from './server/build'
import type { ServerCacheConfig, ServerCacheLayerConfig } from './server/config'
import type { ReactCompilerOptions } from './transform/react-compiler'
import type { ProxyPluginOptions } from '@/proxy/build/vite-plugin'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { text as readRequestText } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_DEVICE_SIZES,
  DEFAULT_FORMATS,
  DEFAULT_IMAGE_SIZES,
  DEFAULT_MINIMUM_CACHE_TTL,
  DEFAULT_QUALITY_LEVELS,
} from '@/image/constants'
import { rariProxy } from '@/proxy/build/vite-plugin'
import { rariRouter } from '@/router/build/vite-plugin'
import { patchBrowserClientForFormActions } from '@/shared/patch-flight-browser-client'
import {
  EXPORT_NAMED_DECLARATION_REGEX,
  EXTENSION_REGEX,
  TSX_EXT_REGEX,
} from '@/shared/regex-constants'
import {
  assertSupportedOutDir,
  resolveClientOutDir,
  resolveDistRoot,
} from '@/shared/utils/dist-paths'
import { clearFileResolverCache, resolveImportToFilePath } from '@/shared/utils/file-resolver'
import { isPathInside, normalizeAssetsDir, pathnameFromUrl, toPosixPath } from '@/shared/utils/path'
import { getRariServerPort, getRequestedServerPort } from '@/shared/utils/server-port'
import {
  aliasEntriesFromRecord,
  errorMessage,
  getErrnoCode,
  isAliasArray,
  isRecord,
  parseJsonArrayRecord,
  parseJsonRecord,
} from '@/shared/utils/type-guards'
import { readViteAliases, resolvePluginPaths } from '@/shared/utils/vite-aliases'
import { getComponentId } from './analysis/component-ids'
import {
  analyzeModuleSource,
  collectExportBindings,
  collectExportNames,
  hasDefaultExport,
  rewriteExportDefaultAsBinding,
  scanImportStatements,
  stripTopLevelDirective,
} from './analysis/directives'
import {
  collectClientComponentPaths,
  invalidateModuleCachePath,
  ModuleAnalysisCache,
  resolveModuleCachePath,
} from './analysis/module-cache'
import { normalizeScanDirs } from './analysis/source-walker'
import {
  buildClientHeadFromBundle,
  buildLayoutCssImportStatements,
  CLIENT_HEAD_FILE,
  collectLayoutCssDevHrefs,
  resetClientHeadExtras,
  VIRTUAL_CLIENT_ENTRY,
} from './client-head'
import { createFindSourceMapURLPlugin } from './find-source-map-url'
import { createMovedFontImportGuard, loadFontPlugin } from './font'
import { HMRCoordinator } from './hmr/coordinator'
import { walkImporters } from './hmr/import-graph'
import { createStaticImagePlugin } from './image/static-import'
import {
  generateMdxRegistryModule,
  isMdxRegistryModuleId,
  resolveMdxRegistryEntries,
} from './mdx/registry'
import { toRariPlugins } from './plugin/types'
import {
  createServerBuildPlugin,
  isServerComponentFromAnalysis,
  RARI_CSS_MODULES_PATTERN,
  scanDirectory,
  ServerComponentBuilder,
} from './server/build'
import {
  isDocumentHtmlRequest,
  isReservedRoutePrefix,
  isWildcardDocumentRequest,
} from './server/document-request'
import { createLayoutCssPlugin } from './server/layout-css-plugin'
import { DEV_CLI_PID_ENV, parseProcessId, watchProcess } from './server/process-watch'
import { RariDevServer, setRariDevServer } from './server/rari-dev-server'
import { clearViteEmitBuilder, getOrCreateViteEmitBuilder } from './server/rsc-vite-build'
import { emitTransformed } from './sourcemap'
import {
  buildClientReferenceReplacementFromImport,
  ensureNamedImportFromModule,
} from './transform/client-import'
import {
  hasRegisterServerReferenceImport,
  transformInlineServerActions,
} from './transform/inline-server-action'
import { transformDefineMdxComponents } from './transform/mdx-components'
import { createReactCompilerPlugin } from './transform/react-compiler'
import { createReactRefreshPlugins } from './transform/react-refresh'
import { getUseCacheTransform } from './transform/use-cache'

const DIST_NOT_BUILT_ERROR =
  '[rari] Runtime dist not built. Run `pnpm build` in the rari package first.'

const PROXY_BODY_MAX_BYTES = 10 * 1024 * 1024

// oxlint-disable-next-line typescript/prefer-readonly-parameter-types
async function readRequestBodyAsBlob(req: IncomingMessage, maxBytes: number): Promise<Blob> {
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  for await (const chunk of req) {
    const bytes = Uint8Array.from(Buffer.from(chunk))
    totalBytes += bytes.byteLength
    if (totalBytes > maxBytes) {
      req.destroy()
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 })
    }
    chunks.push(bytes)
  }

  const body = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new Blob([body])
}

const IMPORT_TYPE_SPECIFIER_REGEX =
  /import\s+type\s+(\{[^}]+\})\s+from\s+["']\.\.?\/([^"']+)["'];?/g
const IMPORT_TYPE_NAMESPACE_REGEX =
  /import\s+type\s+(\*\s+as\s+\w+)\s+from\s+["']\.\.?\/([^"']+)["'];?/g
const IMPORT_TYPE_DEFAULT_REGEX = /import\s+type\s+(\w+)\s+from\s+["']\.\.?\/([^"']+)["'];?/g
const IMPORT_SPECIFIER_REGEX = /import\s+(\{[^}]+\})\s+from\s+["']\.\.?\/([^"']+)["'];?/g
const IMPORT_NAMESPACE_REGEX = /import\s+(\*\s+as\s+\w+)\s+from\s+["']\.\.?\/([^"']+)["'];?/g
const IMPORT_DEFAULT_REGEX = /import\s+(\w+)\s+from\s+["']\.\.?\/([^"']+)["'];?/g
const IMPORT_SIDE_EFFECT_REGEX = /import\s+["']\.\.?\/([^"']+)["'];?/g
const EXPORT_DEFAULT_FUNCTION_DECL_REGEX = /export\s+default\s+(?:async\s+)?function\s+(\w+)/
const USE_CLIENT_DIRECTIVE_REGEX = /^['"]use client['"];?\s*$/gm
const LOCAL_IMPORT_SOURCE_REGEX = /^[./@~#]/

function matchesAliasImport(source: string, aliases: Readonly<Record<string, string>>): boolean {
  for (const alias of Object.keys(aliases)) {
    if (source === alias || source.startsWith(`${alias}/`)) return true
  }
  return false
}

function isMissingPackageExportError(error: unknown): boolean {
  const code = getErrnoCode(error)
  return (
    code === 'ENOENT' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || code === 'ERR_MODULE_NOT_FOUND'
  )
}

function isExactReactAliasFind(find: string | RegExp): boolean {
  return (
    find === 'react' || (find instanceof RegExp && find.source === '^react$' && find.flags === '')
  )
}

const RSC_CLIENT_IMPORT_REGEX =
  /from(\s*)(['"])(?:\.\/vendor\/react-flight-client\/index|rari\/runtime\/vendor\/react-flight-client\/index)\.mjs\2/g
const JSX_TEST_REGEX = /\bJSX\b/

export interface RouterPluginOptions {
  readonly appDir?: string
  readonly extensions?: readonly string[]
}

export interface RariOptions {
  readonly projectRoot?: string
  readonly serverBuild?: Omit<ServerBuildOptions, 'outDir' | 'clientOutDir'>
  readonly serverHandler?: boolean
  readonly proxy?: ProxyPluginOptions | false
  readonly router?: RouterPluginOptions | false
  readonly images?: {
    readonly remotePatterns?: ReadonlyArray<{
      readonly protocol?: 'http' | 'https'
      readonly hostname: string
      readonly port?: string
      readonly pathname?: string
      readonly search?: string
    }>
    readonly localPatterns?: ReadonlyArray<{
      readonly pathname: string
      readonly search?: string
    }>
    readonly includeBundledAssets?: boolean
    readonly deviceSizes?: readonly number[]
    readonly imageSizes?: readonly number[]
    readonly formats?: readonly ('avif' | 'webp')[]
    readonly qualityAllowlist?: readonly number[]
    readonly minimumCacheTTL?: number
  }
  readonly csp?: {
    readonly scriptSrc?: readonly string[]
    readonly styleSrc?: readonly string[]
    readonly imgSrc?: readonly string[]
    readonly fontSrc?: readonly string[]
    readonly connectSrc?: readonly string[]
    readonly defaultSrc?: readonly string[]
    readonly workerSrc?: readonly string[]
    readonly frameAncestors?: readonly string[]
    readonly frameSrc?: readonly string[]
    readonly baseUri?: readonly string[]
    readonly formAction?: readonly string[]
    readonly useNonces?: boolean
    readonly embedderPolicy?: 'credentialless' | 'unsafe-none'
  }
  readonly cacheControl?: {
    readonly routes: Readonly<Record<string, string>>
  }
  readonly action?: {
    readonly allowedOrigins?: readonly string[]
  }
  readonly jsPoolSize?: number
  readonly origin?: string
  readonly htmlLimitedBots?: string
  readonly cache?: ServerCacheConfig
  readonly experimental?: {
    readonly useCache?: boolean
    readonly useCacheRemote?: ServerCacheLayerConfig
  }
  readonly mdx?: MdxPluginOptions
  readonly compiler?: boolean | ReactCompilerOptions
}

const DEFAULT_IMAGE_CONFIG = {
  remotePatterns: [],
  localPatterns: [],
  deviceSizes: DEFAULT_DEVICE_SIZES,
  imageSizes: DEFAULT_IMAGE_SIZES,
  formats: DEFAULT_FORMATS,
  qualityAllowlist: DEFAULT_QUALITY_LEVELS,
  minimumCacheTTL: DEFAULT_MINIMUM_CACHE_TTL,
}

function staticImageLocalPatterns(assetsDir: string): ReadonlyArray<{ readonly pathname: string }> {
  return [{ pathname: `/${normalizeAssetsDir(assetsDir)}/**` }]
}

function mergeLocalPatterns(
  patterns:
    | ReadonlyArray<{
        readonly pathname: string
        readonly search?: string
      }>
    | undefined,
  assetsDir: string,
  includeBundledAssets = true,
): Array<{ pathname: string; search?: string }> {
  const merged: Array<{ pathname: string; search?: string }> = [...(patterns ?? [])]
  if (!includeBundledAssets) return merged
  for (const pattern of staticImageLocalPatterns(assetsDir)) {
    if (!merged.some(entry => entry.pathname === pattern.pathname)) merged.push({ ...pattern })
  }
  return merged
}

const runtimeFileCache = new Map<string, string>()

async function loadRuntimeFile(filename: string): Promise<string> {
  const cached = runtimeFileCache.get(filename)
  if (cached != null && cached !== '') return cached

  const currentFileUrl = import.meta.url
  const currentFilePath = fileURLToPath(currentFileUrl)
  const currentDir = path.dirname(currentFilePath)

  const possiblePaths = [
    path.join(currentDir, 'runtime', filename),
    path.join(currentDir, '../runtime', filename),
  ]

  for (const filePath of possiblePaths) {
    try {
      let content = await fs.promises.readFile(filePath, 'utf-8')

      if (filePath.endsWith('.ts')) {
        content = content.replace(
          IMPORT_TYPE_SPECIFIER_REGEX,
          (match, specifier, modulePath) => `import type ${specifier} from "rari/${modulePath}";`,
        )

        content = content.replace(
          IMPORT_TYPE_NAMESPACE_REGEX,
          (match, specifier, modulePath) => `import type ${specifier} from "rari/${modulePath}";`,
        )

        content = content.replace(
          IMPORT_TYPE_DEFAULT_REGEX,
          (match, specifier, modulePath) => `import type ${specifier} from "rari/${modulePath}";`,
        )

        content = content.replace(
          IMPORT_SPECIFIER_REGEX,
          (match, specifier, modulePath) => `import ${specifier} from "rari/${modulePath}";`,
        )

        content = content.replace(
          IMPORT_NAMESPACE_REGEX,
          (match, specifier, modulePath) => `import ${specifier} from "rari/${modulePath}";`,
        )

        content = content.replace(
          IMPORT_DEFAULT_REGEX,
          (match, specifier, modulePath) => `import ${specifier} from "rari/${modulePath}";`,
        )

        content = content.replace(
          IMPORT_SIDE_EFFECT_REGEX,
          (match, modulePath) => `import "rari/${modulePath}";`,
        )
      }

      runtimeFileCache.set(filename, content)
      return content
    } catch (err) {
      const code = getErrnoCode(err)
      if (code !== 'ENOENT' && code !== 'EISDIR') {
        console.warn(`[rari] Unexpected error reading ${filePath}:`, err)
      }
    }
  }

  throw new Error(`Could not find ${filename}. Tried: ${possiblePaths.join(', ')}`)
}

const RARI_DIST_DIR = path.dirname(fileURLToPath(import.meta.url))
const RARI_PACKAGE_ROOT = path.dirname(RARI_DIST_DIR)

function resolveErrorBoundarySourcePath(): string | null {
  const devSource = path.join(
    RARI_PACKAGE_ROOT,
    'src',
    'runtime',
    'boundaries',
    'error-boundary-wrapper.tsx',
  )
  if (fs.existsSync(devSource)) return path.resolve(devSource)

  try {
    const publishedPath = fileURLToPath(import.meta.resolve('rari/runtime/ErrorBoundaryWrapper'))
    if (fs.existsSync(publishedPath)) return path.resolve(publishedPath)
  } catch {}

  return null
}

const ERROR_BOUNDARY_SOURCE_PATH = resolveErrorBoundarySourcePath()

function resolveRuntimeDistFile(filename: string): string | null {
  const possiblePaths = [
    path.join(RARI_DIST_DIR, 'runtime', filename),
    path.join(RARI_DIST_DIR, '../runtime', filename),
  ]

  for (const filePath of possiblePaths) {
    if (fs.existsSync(filePath)) return filePath
  }

  return null
}

function isRariInternalFile(filePath: string): boolean {
  return filePath.startsWith(RARI_PACKAGE_ROOT)
}

async function loadRscClientRuntime(): Promise<string> {
  return loadRuntimeFile('rsc-client-runtime.mjs')
}

async function loadEntryClient(
  imports: string,
  registrations: string,
  layoutCssImports = '',
): Promise<string> {
  const template = await loadRuntimeFile('entry-client.mjs')
  const body = template
    .replace('/*! @preserve CLIENT_COMPONENT_IMPORTS_PLACEHOLDER */', imports)
    .replace('/*! @preserve CLIENT_COMPONENT_REGISTRATIONS_PLACEHOLDER */', registrations)
  return layoutCssImports !== '' ? `${layoutCssImports}\n${body}` : body
}

async function writeImageConfig(
  projectRoot: string,
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  options: RariOptions,
  assetsDir: string,
  clientOutDir: string,
): Promise<void> {
  const srcDir = path.join(projectRoot, 'src')
  const { getBinaryPath } = await import('@/cli/platform')
  const binaryPath = getBinaryPath()

  const scanImagesTimeoutMs = 60_000
  const result = spawnSync(binaryPath, ['scan-images', '--src', srcDir], {
    encoding: 'utf8',
    cwd: projectRoot,
    shell: false,
    timeout: scanImagesTimeoutMs,
  })

  if (result.error) {
    throw new Error(`Failed to scan for image usage: ${result.error.message}`)
  }

  if (result.signal) {
    throw new Error(`Failed to scan for image usage: process terminated by signal ${result.signal}`)
  }

  if (result.status !== 0) {
    throw new Error(
      `Failed to scan for image usage: ${result.stderr || result.stdout || `exit code ${result.status}`}`,
    )
  }

  let imageManifest: { images: Array<Record<string, unknown>> }
  try {
    imageManifest = { images: parseJsonArrayRecord(result.stdout, 'images') ?? [] }
  } catch (error) {
    const parseMessage =
      error instanceof SyntaxError ? error.message : errorMessage(error, String(error))
    const outputPreview = (result.stdout || result.stderr || '(empty)').slice(0, 500)
    throw new Error(
      `Failed to parse image scanner output as JSON: ${parseMessage}. Scanner output: ${outputPreview}`,
      { cause: error },
    )
  }

  const normalizedAssetsDir = normalizeAssetsDir(assetsDir)
  const imageConfig = {
    ...DEFAULT_IMAGE_CONFIG,
    ...options.images,
    assetsDir: normalizedAssetsDir,
    outDir: toPosixPath(path.relative(projectRoot, clientOutDir)),
    localPatterns: mergeLocalPatterns(
      options.images?.localPatterns,
      normalizedAssetsDir,
      options.images?.includeBundledAssets !== false,
    ),
    preoptimizeManifest: imageManifest.images,
  }

  const serverDir = path.join(path.dirname(clientOutDir), 'server')
  if (!fs.existsSync(serverDir)) fs.mkdirSync(serverDir, { recursive: true })

  const configPath = path.join(serverDir, 'image.json')
  fs.writeFileSync(configPath, JSON.stringify(imageConfig))
}

function tryAppendOptionalReactAlias(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  aliasesToAppend: Array<{ find: string | RegExp; replacement: string }>,
  aliasFinds: ReadonlySet<string>,
  exportPath: string,
): void {
  try {
    const resolved = fileURLToPath(import.meta.resolve(exportPath))
    if (!aliasFinds.has(exportPath)) {
      aliasesToAppend.push({ find: exportPath, replacement: resolved })
    }
  } catch (err) {
    if (!isMissingPackageExportError(err)) {
      console.warn(`[rari] Unexpected error resolving ${exportPath}:`, err)
    }
  }
}

function collectReactAliasAppendages(
  aliasFinds: ReadonlySet<string>,
  hasExactReactAlias: boolean,
): Array<{ find: string | RegExp; replacement: string }> {
  const reactPath = fileURLToPath(import.meta.resolve('react'))
  const reactDomClientPath = fileURLToPath(import.meta.resolve('react-dom/client'))
  const reactJsxRuntimePath = fileURLToPath(import.meta.resolve('react/jsx-runtime'))
  const aliasesToAppend: Array<{ find: string | RegExp; replacement: string }> = []

  if (!aliasFinds.has('react/jsx-runtime')) {
    aliasesToAppend.push({ find: 'react/jsx-runtime', replacement: reactJsxRuntimePath })
  }

  tryAppendOptionalReactAlias(aliasesToAppend, aliasFinds, 'react/jsx-dev-runtime')
  tryAppendOptionalReactAlias(aliasesToAppend, aliasFinds, 'react/compiler-runtime')

  if (!hasExactReactAlias) aliasesToAppend.push({ find: /^react$/, replacement: reactPath })
  if (!aliasFinds.has('react-dom/client')) {
    aliasesToAppend.push({ find: 'react-dom/client', replacement: reactDomClientPath })
  }
  return aliasesToAppend
}

function loadRuntimeDistVirtual(filename: string): string {
  const runtimeFile = resolveRuntimeDistFile(filename)
  if (runtimeFile != null && runtimeFile !== '') return fs.readFileSync(runtimeFile, 'utf-8')
  throw new Error(DIST_NOT_BUILT_ERROR)
}

function resolveFlightClientPaths(): {
  browserClientPath: string
  edgeClientPath: string
} {
  const browserFile = 'react-server-dom-webpack-client.browser.production.js'
  const edgeFile = 'react-server-dom-webpack-client.edge.production.js'
  try {
    const packageDir = path.dirname(
      fileURLToPath(import.meta.resolve('react-server-dom-webpack/package.json')),
    )
    return {
      browserClientPath: path.join(packageDir, 'cjs', browserFile),
      edgeClientPath: path.join(packageDir, 'cjs', edgeFile),
    }
  } catch {
    const rariDir = path.dirname(fileURLToPath(import.meta.url))
    const nmDir = path.resolve(rariDir, '../../node_modules')
    return {
      browserClientPath: path.join(nmDir, 'react-server-dom-webpack/cjs', browserFile),
      edgeClientPath: path.join(nmDir, 'react-server-dom-webpack/cjs', edgeFile),
    }
  }
}

function shouldSkipDevProxy(
  isRscRequest: boolean,
  isDocumentRequest: boolean,
  url: string,
  pathname: string,
): boolean {
  return (
    (!isRscRequest && !isDocumentRequest) ||
    url === '' ||
    isReservedRoutePrefix(pathname, '/api') ||
    isReservedRoutePrefix(pathname, '/rsc')
  )
}

function buildFlightClientVirtualModule(): { code: string } {
  const { browserClientPath, edgeClientPath } = resolveFlightClientPaths()
  const browserSource = fs.readFileSync(browserClientPath, 'utf-8')
  const edgeSource = fs.readFileSync(edgeClientPath, 'utf-8')
  const cjsSource = patchBrowserClientForFormActions(browserSource, edgeSource)

  return {
    code: `
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import { callServer as rariCallServer } from 'rari/runtime/call-server';

const module = { exports: {} };
const exports = module.exports;
(function(module, exports, require, __webpack_require__, __webpack_chunk_load__, __webpack_get_script_filename__) {
${cjsSource}
})(module, module.exports, function require(id) {
  if (id === 'react') return React;
  if (id === 'react-dom') return ReactDOM;
  throw new Error('Cannot require "' + id + '" from react-server-dom-webpack client bundle');
}, function __webpack_require__(id) {
  return globalThis.__rari_require__(id);
}, function __webpack_chunk_load__(chunkId) {
  return globalThis.__rari_chunk_load__(chunkId);
}, function __webpack_get_script_filename__(chunkId) {
  return globalThis.__rari_get_script_filename__(chunkId);
});

const rariFindSourceMapURL = import.meta.env.DEV
  ? function rariFindSourceMapURL(filename, environmentName) {
      const url = new URL('/__rari_findSourceMapURL', window.location.origin);
      url.searchParams.set('filename', filename);
      url.searchParams.set('environmentName', environmentName ?? 'Server');
      return url.href;
    }
  : undefined;

export function createFromFetch(promise, options) {
  return module.exports.createFromFetch(promise, {
    ...options,
    callServer: options?.callServer ?? rariCallServer,
    findSourceMapURL: options?.findSourceMapURL ?? rariFindSourceMapURL,
  });
}

export function createFromReadableStream(stream, options) {
  return module.exports.createFromReadableStream(stream, {
    ...options,
    callServer: options?.callServer ?? rariCallServer,
    findSourceMapURL: options?.findSourceMapURL ?? rariFindSourceMapURL,
  });
}

export function createServerReference(id, callServer, encodeFormAction, findSourceMapURL, functionName) {
  return module.exports.createServerReference(
    id,
    callServer ?? rariCallServer,
    encodeFormAction,
    findSourceMapURL ?? rariFindSourceMapURL,
    functionName,
  );
}

export const encodeReply = module.exports.encodeReply;
export const createTemporaryReferenceSet = module.exports.createTemporaryReferenceSet;
`,
  }
}

function isAllowedMjsLoadPath(realId: string, projectRoot: string): boolean {
  const relativeToRoot = path.relative(projectRoot, realId)
  const isInProjectRoot = !relativeToRoot.startsWith('..') && !path.isAbsolute(relativeToRoot)
  const isInNodeModules = realId.includes(`${path.sep}node_modules${path.sep}`)
  const isInAllowedWorkspacePackage =
    realId.includes(`${path.sep}packages${path.sep}rari${path.sep}`) ||
    realId.includes(`${path.sep}packages${path.sep}use-cache${path.sep}`) ||
    realId.includes(`${path.sep}node_modules${path.sep}rari${path.sep}`) ||
    realId.includes(`${path.sep}node_modules${path.sep}@rari${path.sep}use-cache${path.sep}`)
  return isInProjectRoot || isInNodeModules || isInAllowedWorkspacePackage
}

function tryLoadSafeMjsFile(id: string, projectRoot: string): string | null {
  if (!id.endsWith('.mjs') || !fs.existsSync(id)) return null
  try {
    const realId = fs.realpathSync(id)
    if (isAllowedMjsLoadPath(realId, projectRoot)) return fs.readFileSync(id, 'utf-8')
    console.warn(`[rari] Refusing to load .mjs file outside project root and node_modules: ${id}`)
    return null
  } catch (err) {
    console.warn(`[rari] Error validating .mjs file path: ${id}`, err)
    return null
  }
}

const RUNTIME_DIST_VIRTUALS: ReadonlyMap<string, string> = new Map([
  ['virtual:app-router-provider.tsx', 'AppRouterProvider.mjs'],
  ['virtual:client-router.tsx', 'ClientRouter.mjs'],
])

function buildVirtualImageConfigModule(images: RariOptions['images'] | undefined): string {
  const deviceSizes = images?.deviceSizes ?? DEFAULT_DEVICE_SIZES
  const imageSizes = images?.imageSizes ?? DEFAULT_IMAGE_SIZES
  return `import { configureImageSizes } from 'rari/image/runtime-config'
configureImageSizes(${JSON.stringify({ deviceSizes, imageSizes })})
`
}

async function loadNamedVirtualModule(
  id: string,
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types -- ctx holds mutable analysis cache
  ctx: {
    buildMdxRegistryModule: () => string
    resolveProjectRoot: () => string
    viteRoot: string
    isDevServer: boolean
    resolvedAlias: Readonly<Record<string, string>>
    moduleAnalysisCache: ModuleAnalysisCache
    getKnownClientComponentPaths: () => ReadonlySet<string>
    images?: RariOptions['images']
  },
): Promise<string | { code: string } | undefined> {
  if (id === 'virtual:rari-image-config.ts') {
    return buildVirtualImageConfigModule(ctx.images)
  }

  if (id === 'virtual:rari-mdx-components.ts') return ctx.buildMdxRegistryModule()

  if (id === 'virtual:rari-entry-client.ts') {
    return buildVirtualEntryClientModule(
      ctx.resolveProjectRoot(),
      ctx.viteRoot,
      ctx.isDevServer,
      ctx.resolvedAlias,
      ctx.moduleAnalysisCache,
      ctx.getKnownClientComponentPaths,
    )
  }

  const runtimeDist = RUNTIME_DIST_VIRTUALS.get(id)
  if (runtimeDist != null) return loadRuntimeDistVirtual(runtimeDist)

  if (id === 'virtual:error-boundary-wrapper.tsx') {
    return loadRuntimeDistVirtual('ErrorBoundaryWrapper.mjs')
  }

  if (id === 'virtual:rsc-integration.ts') {
    const code = await loadRscClientRuntime()
    return code.replace(
      RSC_CLIENT_IMPORT_REGEX,
      (_match, whitespace, quote) =>
        `from${whitespace}${quote}virtual:react-flight-client.ts${quote}`,
    )
  }

  if (id === 'virtual:react-flight-client.ts') {
    return buildFlightClientVirtualModule()
  }

  return undefined
}

function tryResolveProductionServerComponent(
  id: string,
  isServerComponent: (filePath: string) => boolean,
): { id: string; external: true } | null {
  if (process.env.NODE_ENV !== 'production') return null
  try {
    const resolvedPath = path.resolve(id)
    if (fs.existsSync(resolvedPath) && isServerComponent(resolvedPath)) {
      return { id, external: true }
    }
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      console.warn('[rari] Unexpected error resolving server component:', id, err)
    }
  }
  return null
}

const RARI_IMAGE_MODULE_REGEX = /node_modules[/\\]rari[/\\]dist[/\\]image\.mjs$/

const FRAMEWORK_CHUNKS = [
  { name: 'react', packages: ['react'], priority: -1 },
  { name: 'react-dom', packages: ['react-dom', 'scheduler'], priority: -2 },
  { name: 'rari', packages: ['rari'], priority: -3 },
] as const

function packageNameOf(moduleId: string): string {
  const [scopeOrName, name] = moduleId
    .slice(moduleId.lastIndexOf('node_modules') + 'node_modules'.length + 1)
    .split(/[/\\]/)
  return scopeOrName.startsWith('@') ? `${scopeOrName}/${name}` : scopeOrName
}

function belongsToPackages(
  moduleId: string,
  packages: readonly string[],
  userGroups: ReadonlyArray<{ readonly test?: unknown }>,
): boolean {
  if (!moduleId.includes('node_modules') || RARI_IMAGE_MODULE_REGEX.test(moduleId)) return false

  for (const group of userGroups) {
    if (group.test == null) continue
    let testResult = false
    if (typeof group.test === 'function') {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const testFn = group.test as (id: string) => unknown
      testResult = Boolean(testFn(moduleId))
    } else if (group.test instanceof RegExp) {
      testResult = group.test.test(moduleId)
    } else if (typeof group.test === 'string') {
      testResult = moduleId.includes(group.test)
    }
    if (testResult) return false
  }

  return packages.includes(packageNameOf(moduleId))
}

function copyProxyRequestHeaders(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  reqHeaders: Readonly<Record<string, string | string[] | undefined>>,
  serverPort: string,
): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(reqHeaders)) {
    if (typeof value === 'string') headers[key] = value
    else if (Array.isArray(value)) headers[key] = value.join(',')
  }
  headers.host = `localhost:${serverPort}`
  headers['accept-encoding'] = 'identity'
  return headers
}

async function streamProxyResponseBody(
  response: Response,
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  res: {
    write: (chunk: Buffer) => void
    end: () => void
    headersSent: boolean
    statusCode: number
  },
  method: string,
): Promise<void> {
  if (method === 'HEAD' || !response.body) {
    res.end()
    return
  }

  const reader = response.body.getReader()
  try {
    let streamDone = false
    while (!streamDone) {
      const { done, value } = await reader.read()
      streamDone = done
      if (!streamDone && value != null) res.write(Buffer.from(value))
    }
    res.end()
  } catch (streamError) {
    console.error('[rari] Stream error:', streamError)
    if (!res.headersSent) res.statusCode = 500
    res.end()
  }
}

const VIRTUAL_MODULE_RESOLUTIONS: ReadonlyMap<string, string> = new Map([
  ['virtual:rsc-integration', 'virtual:rsc-integration.ts'],
  ['virtual:rsc-integration.ts', 'virtual:rsc-integration.ts'],
  ['virtual:rari-entry-client', 'virtual:rari-entry-client.ts'],
  ['virtual:rari-entry-client.ts', 'virtual:rari-entry-client.ts'],
  ['virtual:react-flight-client', 'virtual:react-flight-client.ts'],
  ['virtual:react-flight-client.ts', 'virtual:react-flight-client.ts'],
  ['virtual:app-router-provider', 'virtual:app-router-provider.tsx'],
  ['virtual:app-router-provider.tsx', 'virtual:app-router-provider.tsx'],
  ['virtual:client-router', 'virtual:client-router.tsx'],
  ['virtual:client-router.tsx', 'virtual:client-router.tsx'],
  ['virtual:error-boundary-wrapper', 'virtual:error-boundary-wrapper.tsx'],
  ['virtual:error-boundary-wrapper.tsx', 'virtual:error-boundary-wrapper.tsx'],
  ['virtual:rari-mdx-components', 'virtual:rari-mdx-components.ts'],
  ['virtual:rari-mdx-components.ts', 'virtual:rari-mdx-components.ts'],
  ['virtual:rari-image-config', 'virtual:rari-image-config.ts'],
  ['virtual:rari-image-config.ts', 'virtual:rari-image-config.ts'],
])

function resolveVirtualModuleId(id: string): string | null {
  if (isMdxRegistryModuleId(id)) return 'virtual:rari-mdx-components.ts'
  return VIRTUAL_MODULE_RESOLUTIONS.get(id) ?? null
}

function findExistingFile(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function resolveVirtualRelativeImport(id: string, importer: string): string | null {
  if (id.startsWith('./')) {
    const runtimeFile = resolveRuntimeDistFile(path.basename(id))
    return runtimeFile != null && runtimeFile !== '' ? runtimeFile : null
  }

  if (!id.startsWith('../')) return null

  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  const runtimeDir = findExistingFile([
    path.join(currentDir, 'runtime'),
    path.join(currentDir, '../runtime'),
  ])

  if (runtimeDir != null) {
    const found = findExistingFile([
      path.join(runtimeDir, id),
      path.join(runtimeDir, '../dist', path.basename(id)),
    ])
    if (found != null) return found
  } else {
    console.warn(
      `[rari] Runtime directory not found, attempting fallback resolution for virtual import.\n` +
        `  Importer: ${importer}\n` +
        `  ID: ${id}\n` +
        `  Current Dir: ${currentDir}\n` +
        `  Hint: Runtime lookup failed, trying currentDir as fallback`,
    )
  }

  return findExistingFile([
    path.join(currentDir, id),
    path.join(currentDir, '../dist', path.basename(id)),
  ])
}

function detectClientComponentExportMeta(
  componentPath: string,
  moduleAnalysisCache: ModuleAnalysisCache,
): { exportName: string; displayName: string } {
  let hasNamedExport = false
  let namedExportName = ''
  try {
    const analysis = moduleAnalysisCache.get(componentPath)
    if (!analysis.hasDefaultExport) {
      const code = moduleAnalysisCache.getSource(componentPath)
      const namedExportMatch = code.match(EXPORT_NAMED_DECLARATION_REGEX)
      if (namedExportMatch) {
        hasNamedExport = true
        namedExportName = namedExportMatch[1]
      }
    }
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      console.warn(
        '[rari] Unexpected error reading component for export detection:',
        componentPath,
        err,
      )
    }
  }

  return {
    exportName: hasNamedExport ? namedExportName : 'default',
    displayName: hasNamedExport
      ? namedExportName
      : path.basename(componentPath, path.extname(componentPath)),
  }
}

function buildLazyLoaderEntry(
  componentPath: string,
  projectRoot: string,
  viteRoot: string,
  isDevServer: boolean,
  moduleAnalysisCache: ModuleAnalysisCache,
): string {
  const relativePath = toPosixPath(path.relative(projectRoot, componentPath))
  const viteRelativePath = toPosixPath(path.relative(viteRoot, componentPath))
  const componentId = relativePath.replace(TSX_EXT_REGEX, '')
  const registrationPath =
    relativePath.startsWith('..') || path.isAbsolute(relativePath)
      ? toPosixPath(componentPath)
      : relativePath
  const { exportName, displayName } = detectClientComponentExportMeta(
    componentPath,
    moduleAnalysisCache,
  )

  const isOutsideViteRoot = viteRelativePath.startsWith('..') || path.isAbsolute(viteRelativePath)
  const importPath = isOutsideViteRoot ? toPosixPath(componentPath) : `/${viteRelativePath}`
  const devServerUrl = isOutsideViteRoot ? path.posix.join('/@fs/', importPath) : importPath

  return `  "${registrationPath}": {
    id: "${componentId}",
    path: "${registrationPath}",${isDevServer ? `\n    url: ${JSON.stringify(devServerUrl)},` : ''}
    exportName: "${exportName}",
    displayName: "${displayName}",
    type: "client",
    loader: () => import(${JSON.stringify(importPath)}),
    component: null,
    loading: false,
    registered: false
  }`
}

const RARI_IMAGE_LAZY_ENTRY = `  "rari/image": {
    id: "rari/image",
    path: "rari/image",
    exportName: "Image",
    displayName: "Image",
    type: "client",
    loader: () => import("rari/image"),
    component: null,
    loading: false,
    registered: false
  }`

function buildExternalClientRegistrations(
  externalClientComponents: ReadonlyArray<{
    readonly path: string
    readonly exports: readonly string[]
  }>,
): { imports: string; registrations: string } {
  const imports = externalClientComponents
    .map((ext, index) => `import * as ExternalModule${index} from '${ext.path}';`)
    .join('\n')

  const registrations = externalClientComponents
    .flatMap((ext, index) =>
      ext.exports.map(exportName => {
        const fullId = `${ext.path}#${exportName}`
        return `
globalThis['~clientComponents'] = globalThis['~clientComponents'] || {};
{
  const entry = {
    id: "${exportName}",
    path: "${ext.path}",
    type: "client",
    component: ExternalModule${index},
    registered: true
  };
  globalThis['~clientComponents']["${fullId}"] = entry;
  globalThis['~clientComponents']["${ext.path}"] = entry;
}`
      }),
    )
    .join('\n')

  return { imports, registrations }
}

async function buildVirtualEntryClientModule(
  projectRoot: string,
  viteRoot: string,
  isDevServer: boolean,
  resolvedAlias: Readonly<Record<string, string>>,
  moduleAnalysisCache: ModuleAnalysisCache,
  getKnownClientComponentPaths: () => ReadonlySet<string>,
): Promise<string> {
  const srcDir = path.join(projectRoot, 'src')
  const scannedClientComponents = collectClientComponentPaths(
    normalizeScanDirs(srcDir, Object.values(resolvedAlias)),
    moduleAnalysisCache,
  )

  const allClientComponents = getKnownClientComponentPaths().union(new Set(scannedClientComponents))

  const externalClientComponents = [
    {
      path: 'virtual:error-boundary-wrapper.tsx',
      exports: ['NotFoundBoundary', 'ErrorBoundaryWrapper'],
    },
  ]

  const clientComponentsArray = [...allClientComponents].filter(componentPath => {
    try {
      return moduleAnalysisCache.get(componentPath).topLevelUseClient
    } catch {
      return false
    }
  })

  const lazyLoaderRegistry = [
    ...clientComponentsArray.map(componentPath =>
      buildLazyLoaderEntry(componentPath, projectRoot, viteRoot, isDevServer, moduleAnalysisCache),
    ),
    RARI_IMAGE_LAZY_ENTRY,
  ].join(',\n')

  const external = buildExternalClientRegistrations(externalClientComponents)

  const registrations = `
const lazyComponentRegistry = {
${lazyLoaderRegistry}
};

for (const [path, config] of Object.entries(lazyComponentRegistry)) {
  globalThis['~clientComponents'][path] = config;
  globalThis['~clientComponents'][config.id] = config;
  const fullId = path + '#' + config.exportName;
  globalThis['~clientComponents'][fullId] = config;
}
`

  const allRegistrations = [registrations, external.registrations].filter(Boolean).join('\n')
  const layoutCssImports = buildLayoutCssImportStatements(projectRoot, resolvedAlias)

  return loadEntryClient(external.imports, allRegistrations, layoutCssImports)
}

function applyRariEnvironments(config: UserConfig): void {
  config.build ??= {}
  config.build.outDir ??= 'dist/client'

  config.environments ??= {}

  config.environments.rsc = {
    consumer: 'server',
    resolve: { conditions: ['react-server', 'node', 'import'] },
    build: {
      outDir: 'dist/server',
      write: false,
      copyPublicDir: false,
      emitAssets: true,
    },
    ...config.environments.rsc,
  }

  config.environments.ssr = {
    consumer: 'server',
    resolve: { conditions: ['node', 'import'] },
    build: {
      outDir: 'dist/ssr',
      write: false,
      copyPublicDir: false,
      emitAssets: true,
    },
    ...config.environments.ssr,
  }

  config.environments.client = {
    consumer: 'client',
    resolve: { conditions: ['browser', 'import'] },
    build: {
      outDir: config.build.outDir,
      copyPublicDir: true,
    },
    ...config.environments.client,
  }
}

function applyRariOptimizeDeps(config: UserConfig): void {
  config.optimizeDeps ??= {}
  config.optimizeDeps.include ??= []

  const coreOptimizeDeps = [
    'react',
    'react-dom',
    'react-dom/client',
    'react-dom/server',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
  ]

  for (const dep of coreOptimizeDeps) {
    if (!config.optimizeDeps.include.includes(dep)) config.optimizeDeps.include.push(dep)
  }

  config.optimizeDeps.exclude ??= []
  if (!config.optimizeDeps.exclude.includes('rari')) config.optimizeDeps.exclude.push('rari')
}

const SERVER_START_TIMEOUT_MS = 10_000

// oxlint-disable-next-line typescript/prefer-readonly-parameter-types
function rariDevServerProxy(rariServer: RariDevServer): ProxyOptions {
  let liveOptions: ProxyOptions | null = null
  return {
    changeOrigin: true,
    secure: false,
    configure: (_proxy, options) => {
      liveOptions = options
    },
    bypass: async (req, res) => {
      const url = await rariServer.waitForUrl(SERVER_START_TIMEOUT_MS)
      if (url != null && liveOptions != null) {
        liveOptions.target = url
        return undefined
      }
      if (res == null) return false
      res.statusCode = 503
      res.end('Server not ready')
      return req.url ?? '/'
    },
  }
}

// oxlint-disable-next-line typescript/prefer-readonly-parameter-types
function applyRariServerProxy(config: UserConfig, rariServer: RariDevServer | null): void {
  config.server ??= {}
  config.server.proxy ??= {}
  const createProxy = (): ProxyOptions =>
    rariServer != null
      ? rariDevServerProxy(rariServer)
      : {
          target: `http://localhost:${getRariServerPort()}`,
          changeOrigin: true,
          secure: false,
        }

  config.server.proxy['/api'] = { ...createProxy(), ws: true }
  config.server.proxy['/_rari'] = { ...createProxy(), ws: true }
  config.server.proxy['/assets'] = createProxy()
}

const rariFrameworkGroupOwners = new WeakMap<object, object>()

function ensureRariFrameworkGroups(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  userGroups: Array<object & { test?: unknown; name?: unknown; debugName?: string }>,
): void {
  let hasOwnedFrameworkGroups = false
  for (let i = userGroups.length - 1; i >= 0; i--) {
    const group = userGroups[i]
    if (!rariFrameworkGroupOwners.has(group)) continue
    if (rariFrameworkGroupOwners.get(group) === userGroups) {
      hasOwnedFrameworkGroups = true
      continue
    }
    userGroups.splice(i, 1)
  }
  if (hasOwnedFrameworkGroups) return

  for (const { name, packages, priority } of FRAMEWORK_CHUNKS) {
    const frameworkGroup = {
      debugName: `rari-framework:${name}`,
      name: (moduleId: string) => (belongsToPackages(moduleId, packages, userGroups) ? name : null),
      priority,
    }
    rariFrameworkGroupOwners.set(frameworkGroup, userGroups)
    userGroups.push(frameworkGroup)
  }
}

function applyRariBuildCodeSplitting(config: UserConfig): void {
  config.build ??= {}
  config.build.rolldownOptions ??= {}
  config.build.rolldownOptions.input = { main: VIRTUAL_CLIENT_ENTRY }
  splitFrameworkChunks(config.build)
}

// oxlint-disable-next-line typescript/prefer-readonly-parameter-types
function splitFrameworkChunks(build: Pick<BuildEnvironmentOptions, 'rolldownOptions'>): void {
  build.rolldownOptions ??= {}
  build.rolldownOptions.output ??= {}
  const { output: configured } = build.rolldownOptions
  const outputs = Array.isArray(configured) ? configured : [configured]

  for (const output of outputs) {
    if (output.codeSplitting !== false && typeof output.codeSplitting !== 'object') {
      output.codeSplitting = {}
    }
    if (typeof output.codeSplitting === 'object') {
      output.codeSplitting.groups ??= []
      ensureRariFrameworkGroups(output.codeSplitting.groups)
    }
  }
}

function applyRariClientBuildInput(config: UserConfig): void {
  config.environments!.client.build ??= {}
  config.environments!.client.build.rolldownOptions ??= {}
  config.environments!.client.build.rolldownOptions.input = {
    main: VIRTUAL_CLIENT_ENTRY,
  }
  config.environments!.client.build.rolldownOptions.external ??= []

  const external = config.environments!.client.build.rolldownOptions.external
  if (Array.isArray(external)) {
    const rsdwClientIndex = external.indexOf('react-server-dom-webpack/client')
    if (rsdwClientIndex !== -1) external.splice(rsdwClientIndex, 1)
  }
}

function normalizeResolveAliases(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  resolveOptions: NonNullable<UserConfig['resolve']>,
): Array<{ find: string | RegExp; replacement: string }> {
  let existingAlias: Array<{ find: string | RegExp; replacement: string }> = []
  if (isAliasArray(resolveOptions.alias)) {
    existingAlias = resolveOptions.alias
  } else if (isRecord(resolveOptions.alias)) {
    existingAlias = aliasEntriesFromRecord(resolveOptions.alias)
  }
  return existingAlias.map(entry =>
    entry.find === 'react' ? { find: /^react$/, replacement: entry.replacement } : entry,
  )
}

function handleDevProxyError(
  error: unknown,
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  res: { headersSent: boolean; statusCode: number; end: (body?: string) => void },
  isRscRequest: boolean,
): void {
  const statusCode =
    isRecord(error) && typeof error.statusCode === 'number' ? error.statusCode : undefined
  if (statusCode === 413) {
    if (!res.headersSent) {
      res.statusCode = 413
      res.end('Request Entity Too Large')
    }
    return
  }
  console.error(`[rari] Failed to proxy ${isRscRequest ? 'RSC' : 'HTML'} request:`, error)
  if (!res.headersSent) {
    res.statusCode = 500
    res.end('Internal Server Error')
  }
}

export function defineRariOptions(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  config: RariOptions,
): RariOptions {
  return config
}

export function rari(
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
  options: RariOptions = {},
): RariPlugin[] {
  if (options.jsPoolSize != null) {
    const size = options.jsPoolSize
    if (!Number.isInteger(size) || size < 1 || !Number.isFinite(size)) {
      throw new Error(`jsPoolSize must be a finite positive integer; received ${String(size)}`)
    }
  }

  const componentTypeCache = new Map<string, 'client' | 'server' | 'unknown'>()
  const clientComponents = new Set<string>()
  const clientEntries = new Set<string>()
  const clientImports = new Map<string, ReadonlySet<string>>()
  const clientImporters = new Map<string, Set<string>>()
  const moduleAnalysisCache = new ModuleAnalysisCache()
  let devServerComponentBuilder: ServerComponentBuilder | null = null
  let rariDevServer: RariDevServer | null = null

  let hmrCoordinator: HMRCoordinator | null = null
  const resolvedAlias: Record<string, string> = {}
  let resolvedAssetsDir = 'assets'
  let resolvedClientOutDir = path.join(process.cwd(), 'dist', 'client')
  let resolvedDistRoot = path.join(process.cwd(), 'dist')
  let cachedMdxRegistryModule: string | null = null
  let ensureHmrReady: (() => Promise<void>) | null = null

  const SPECIAL_ROUTE_FILE_BASES = [
    'page',
    'layout',
    'template',
    'loading',
    'error',
    'not-found',
  ] as const

  function isAppRouterSpecialRouteFile(file: string): boolean {
    const isAppRouterFile = file.includes('/app/') || file.includes('\\app\\')
    if (!isAppRouterFile) return false
    return SPECIAL_ROUTE_FILE_BASES.some(
      base =>
        file.endsWith(`${base}.tsx`) ||
        file.endsWith(`${base}.jsx`) ||
        file.endsWith(`${base}.ts`) ||
        file.endsWith(`${base}.js`),
    )
  }

  const appRouterHmrInFlight = new Map<string, Promise<boolean>>()
  const appRouterHmrDirty = new Set<string>()
  let servedLayoutCss = ''
  let layoutCssRefreshes: Promise<void> = Promise.resolve()

  function readLayoutCssHrefs(): string[] {
    const projectRoot =
      options.projectRoot != null && options.projectRoot !== ''
        ? options.projectRoot
        : process.cwd()
    return collectLayoutCssDevHrefs(projectRoot, resolvedAlias)
  }

  async function refreshLayoutCss(viteServer: ViteDevServer): Promise<void> {
    if (hmrCoordinator == null) await ensureHmrReady?.()
    if (hmrCoordinator == null) return

    const hrefs = readLayoutCssHrefs()
    const layoutCss = hrefs.join()
    if (layoutCss === servedLayoutCss) return

    const { moduleGraph, hot } = viteServer.environments.client
    const entry = moduleGraph.getModuleById('virtual:rari-entry-client.ts')
    if (entry != null) moduleGraph.invalidateModule(entry)
    await hmrCoordinator.updateLayoutCss(hrefs)
    servedLayoutCss = layoutCss
    hot.send({ type: 'full-reload' })
  }

  async function reloadForNewLayoutCss(viteServer: ViteDevServer): Promise<void> {
    const refresh = layoutCssRefreshes.then(async () => refreshLayoutCss(viteServer))
    layoutCssRefreshes = refresh.catch(() => {})
    return refresh
  }

  async function reloadForDeletedAppRouterFile(
    file: string,
    viteServer: ViteDevServer,
  ): Promise<void> {
    try {
      await reloadForNewLayoutCss(viteServer)
    } catch (error) {
      console.error(
        '[rari] HMR: Failed to update layout CSS after deleting',
        `${file}:`,
        errorMessage(error, String(error)),
      )
    }
  }

  async function rebuildAppRouterFile(file: string, viteServer: ViteDevServer): Promise<boolean> {
    const existing = appRouterHmrInFlight.get(file)
    if (existing != null) {
      appRouterHmrDirty.add(file)
      return existing
    }

    const run = (async () => {
      let succeeded = false
      do {
        appRouterHmrDirty.delete(file)
        if (hmrCoordinator == null && ensureHmrReady != null) await ensureHmrReady()
        if (hmrCoordinator == null) {
          console.error(`[rari] HMR: coordinator not ready for ${file}`)
          return succeeded
        }
        try {
          await hmrCoordinator.rebuildAndNotifyNow(file, viteServer)
          succeeded = true
          await reloadForNewLayoutCss(viteServer)
        } catch (error) {
          console.error(
            '[rari] HMR: Failed to rebuild app router file',
            `${file}:`,
            errorMessage(error, String(error)),
          )
        }
      } while (appRouterHmrDirty.has(file))
      return succeeded
    })().finally(() => {
      appRouterHmrInFlight.delete(file)
    })

    appRouterHmrInFlight.set(file, run)
    return run
  }

  function invalidateMdxRegistryModuleCache(): void {
    cachedMdxRegistryModule = null
  }

  function buildMdxRegistryModule(): string {
    if (cachedMdxRegistryModule != null && cachedMdxRegistryModule !== '')
      return cachedMdxRegistryModule

    const projectRoot =
      options.projectRoot != null && options.projectRoot !== ''
        ? options.projectRoot
        : process.cwd()
    const entries = resolveMdxRegistryEntries({
      projectRoot,
      mdxOptions: options.mdx,
      alias: resolvedAlias,
      cache: moduleAnalysisCache,
    })

    cachedMdxRegistryModule = generateMdxRegistryModule(entries)
    return cachedMdxRegistryModule
  }

  function getComponentType(filePath: string): 'client' | 'server' | 'unknown' | undefined {
    return componentTypeCache.get(resolveModuleCachePath(filePath))
  }

  function clientReferenceIdForPath(absolutePath: string): string {
    const projectRoot =
      options.projectRoot != null && options.projectRoot !== ''
        ? options.projectRoot
        : process.cwd()
    const relative = toPosixPath(path.relative(projectRoot, absolutePath))
    if (relative.startsWith('..') || path.isAbsolute(relative)) return toPosixPath(absolutePath)
    return relative
  }

  function setComponentType(filePath: string, type: 'client' | 'server' | 'unknown'): void {
    componentTypeCache.set(resolveModuleCachePath(filePath), type)
  }

  function deleteComponentType(filePath: string): void {
    invalidateModuleCachePath(componentTypeCache, filePath)
  }

  function addTrackedClientComponent(filePath: string): void {
    clientComponents.add(resolveModuleCachePath(filePath))
  }

  function hasTrackedClientComponent(filePath: string): boolean {
    return clientComponents.has(resolveModuleCachePath(filePath))
  }

  function removeTrackedClientComponent(filePath: string): void {
    clientComponents.delete(filePath)
    try {
      clientComponents.delete(fs.realpathSync(filePath))
    } catch {
      clientComponents.delete(path.resolve(filePath))
    }
  }

  function getKnownClientComponentPaths(): Set<string> {
    const paths = new Set(clientComponents)

    if (devServerComponentBuilder) {
      for (const componentPath of devServerComponentBuilder.getClientComponentPaths())
        paths.add(componentPath)
    }

    return paths
  }

  function isServerComponent(filePath: string): boolean {
    if (filePath.includes('node_modules') || isRariInternalFile(filePath)) return false

    const resolvedPath = resolveModuleCachePath(filePath)

    try {
      const analysis = moduleAnalysisCache.get(filePath)
      return isServerComponentFromAnalysis(resolvedPath, analysis)
    } catch {
      return false
    }
  }

  function parseExportedNames(code: string, analysis?: ModuleAnalysis): string[] {
    try {
      const exportedNames = new Set(collectExportNames(code))
      if (analysis?.hasDefaultExport ?? hasDefaultExport(code)) exportedNames.add('default')
      return [...exportedNames]
    } catch {
      return []
    }
  }

  function appendHmrAcceptStub(code: string): string {
    return `${code}

if (import.meta.hot) {
  import.meta.hot.accept(() => {
  });
}`
  }

  function registerDefaultServerExport(newCode: string, idJson: string): string {
    const functionDeclMatch = EXPORT_DEFAULT_FUNCTION_DECL_REGEX.exec(newCode)
    if (functionDeclMatch) {
      const functionName = functionDeclMatch[1]
      newCode += `\n// Register server reference for default export\n`
      newCode += `registerServerReference(${functionName}, ${idJson}, ${JSON.stringify('default')});\n`
      return newCode
    }

    const tempVarName = '__default_export__'
    const rewritten = rewriteExportDefaultAsBinding(newCode, tempVarName)
    if (rewritten == null) return newCode
    newCode = rewritten
    newCode += `\n// Register server reference for default export\n`
    newCode += `if (typeof ${tempVarName} === "function") {\n`
    newCode += `  registerServerReference(${tempVarName}, ${idJson}, ${JSON.stringify('default')});\n`
    newCode += `}\n`
    return newCode
  }

  function appendNamedServerExportRegistration(
    newCode: string,
    name: string,
    idJson: string,
    local = name,
  ): string {
    newCode += `\n// Register server reference for ${name}\n`
    newCode += `if (typeof ${local} === "function") {\n`
    newCode += `  registerServerReference(${local}, ${idJson}, ${JSON.stringify(name)});\n`
    newCode += `}\n`
    return newCode
  }

  function registerBoundServerExport(
    newCode: string,
    binding: ExportBinding,
    idJson: string,
    index: number,
  ): string {
    if (binding.from === undefined)
      return appendNamedServerExportRegistration(newCode, binding.exported, idJson, binding.local)

    let local = `__rari_server_reexport_${index}`
    while (newCode.includes(local)) local += '_'
    const register = `${local}_register`
    newCode += `import { ${binding.local} as ${local} } from ${binding.from};\n`
    newCode += `\n// Register server reference for ${binding.exported}\n`
    newCode += `const ${register} = () => {\n`
    newCode += `  if (typeof ${local} === "function") registerServerReference(${local}, ${idJson}, ${JSON.stringify(binding.exported)});\n`
    newCode += `};\n`
    newCode += `try { ${register}(); } catch { queueMicrotask(${register}); }\n`
    return newCode
  }

  function registerServerExports(
    code: string,
    exportedNames: readonly string[],
    idJson: string,
    inlineRewritten: readonly string[],
  ): string {
    const bindings = new Map(
      collectExportBindings(code).map(binding => [binding.exported, binding]),
    )
    let newCode = code
    let reexportCount = 0
    for (const name of exportedNames) {
      const binding = bindings.get(name)
      if (binding && (binding.from !== undefined || binding.local !== name)) {
        newCode = registerBoundServerExport(newCode, binding, idJson, reexportCount++)
      } else if (name === 'default') {
        newCode = registerDefaultServerExport(newCode, idJson)
      } else if (!inlineRewritten.includes(name)) {
        newCode = appendNamedServerExportRegistration(newCode, name, idJson)
      }
    }
    return newCode
  }

  function transformServerModule(code: string, id: string, analysis: ModuleAnalysis): string {
    const projectRoot =
      options.projectRoot != null && options.projectRoot !== ''
        ? options.projectRoot
        : process.cwd()
    const moduleId = getComponentId(id, projectRoot)

    const inlineTransformed = transformInlineServerActions(code, moduleId)
    let newCode = inlineTransformed?.code ?? code

    if (!analysis.topLevelUseServer) {
      if (inlineTransformed == null) return code
      return appendHmrAcceptStub(newCode)
    }

    const exportedNames = parseExportedNames(newCode, analysis)
    if (exportedNames.length === 0 && inlineTransformed == null) {
      return stripTopLevelDirective(newCode, 'use server')
    }

    const idJson = JSON.stringify(moduleId)
    if (!hasRegisterServerReferenceImport(newCode)) {
      newCode += '\n\nimport {registerServerReference} from "rari/runtime/rsc-references";\n'
    } else {
      newCode += '\n'
    }

    newCode = registerServerExports(
      newCode,
      exportedNames,
      idJson,
      inlineTransformed?.rewrittenExportNames ?? [],
    )

    newCode = stripTopLevelDirective(newCode, 'use server')
    return appendHmrAcceptStub(newCode)
  }

  function buildServerReferenceClientStub(
    code: string,
    id: string,
    analysis: ModuleAnalysis,
    projectRoot: string,
  ): string {
    const exportedNames = parseExportedNames(code, analysis)
    if (exportedNames.length === 0) return ''

    const moduleId = getComponentId(id, projectRoot)
    let newCode = 'import { createServerReference } from "virtual:react-flight-client";\n'
    newCode += 'import { callServer } from "rari/runtime/call-server";\n'

    for (const name of exportedNames) {
      const refId = `${moduleId}#${name}`
      const refIdJson = JSON.stringify(refId)
      if (name === 'default')
        newCode += `export default createServerReference(${refIdJson}, callServer);\n`
      else newCode += `export const ${name} = createServerReference(${refIdJson}, callServer);\n`
    }

    return newCode
  }

  function transformClientModule(code: string, id: string, analysis: ModuleAnalysis): string {
    const projectRoot =
      options.projectRoot != null && options.projectRoot !== ''
        ? options.projectRoot
        : process.cwd()
    const isServerComp = isServerComponent(id)

    if (analysis.topLevelUseServer) {
      return buildServerReferenceClientStub(code, id, analysis, projectRoot)
    }

    if (isServerComp) {
      console.warn(`[rari] Server component ${id} should not be imported in client bundle`)
      return ''
    }

    if (!analysis.topLevelUseClient) return code

    const exportedNames = parseExportedNames(code, analysis)
    if (exportedNames.length === 0) return ''

    const idJson = JSON.stringify(id)
    let newCode = 'import {registerClientReference} from "rari/runtime/rsc-references";\n'

    for (const name of exportedNames) {
      if (name === 'default') {
        const errorMsg = `Attempted to call the default export of ${id} from the server but it's on the client. It's not possible to invoke a client function from the server, it can only be rendered as a Component or passed to props of a Client Component.`
        newCode += 'export default '
        newCode += 'registerClientReference(function() {'
        newCode += `throw new Error(${JSON.stringify(errorMsg)});`
      } else {
        const errorMsg = `Attempted to call ${name}() from the server but ${name} is on the client. It's not possible to invoke a client function from the server, it can only be rendered as a Component or passed to props of a Client Component.`
        newCode += `export const ${name} = `
        newCode += 'registerClientReference(function() {'
        newCode += `throw new Error(${JSON.stringify(errorMsg)});`
      }
      newCode += '},'
      newCode += `${idJson},`
      newCode += `${JSON.stringify(name)});\n`
    }

    return newCode
  }

  function transformClientModuleForClient(
    code: string,
    _id: string,
    analysis: ModuleAnalysis,
  ): string {
    if (!analysis.topLevelUseClient) return code

    const exportedNames = parseExportedNames(code, analysis)
    if (exportedNames.length === 0) return code

    return code.replace(USE_CLIENT_DIRECTIVE_REGEX, '')
  }

  function isClientBoundaryModule(filePath: string): boolean {
    if (
      filePath.includes('virtual:client-router') ||
      filePath.includes('virtual:app-router-provider') ||
      filePath.includes('virtual:error-boundary-wrapper') ||
      filePath.includes('/navigation/client-router') ||
      filePath.includes('/flight/app-router-provider')
    ) {
      return true
    }
    if (
      ERROR_BOUNDARY_SOURCE_PATH != null &&
      path.resolve(filePath) === ERROR_BOUNDARY_SOURCE_PATH
    ) {
      return true
    }
    if (!fs.existsSync(filePath)) return false
    try {
      return moduleAnalysisCache.get(filePath).topLevelUseClient
    } catch {
      return false
    }
  }

  function rewriteClientImportsForServerEnvironment(source: string, fileId: string): string {
    let modifiedCode = source
    const replacements: Array<{ start: number; end: number; replacement: string }> = []
    const clientRefHelpers = new Set<string>()

    for (const imp of scanImportStatements(modifiedCode)) {
      if (imp.typeOnly || imp.sideEffectOnly) continue
      if (
        !LOCAL_IMPORT_SOURCE_REGEX.test(imp.source) &&
        !matchesAliasImport(imp.source, resolvedAlias)
      ) {
        continue
      }

      const resolvedImportPath = resolveImportToFilePath(imp.source, fileId, resolvedAlias)
      if (!isClientBoundaryModule(resolvedImportPath)) continue

      setComponentType(resolvedImportPath, 'client')
      addTrackedClientComponent(resolvedImportPath)

      const clientRefReplacement = buildClientReferenceReplacementFromImport(
        imp,
        clientReferenceIdForPath(resolvedImportPath),
      )
      if (clientRefReplacement.code === '') continue

      for (const helper of clientRefReplacement.helpers) clientRefHelpers.add(helper)
      replacements.push({
        start: imp.start,
        end: imp.end,
        replacement: clientRefReplacement.code,
      })
    }

    if (replacements.length === 0) return modifiedCode

    for (const { start, end, replacement } of replacements.toSorted((a, b) => b.start - a.start)) {
      modifiedCode = modifiedCode.slice(0, start) + replacement + modifiedCode.slice(end)
    }

    if (clientRefHelpers.size > 0) {
      modifiedCode = ensureNamedImportFromModule(modifiedCode, 'rari/runtime/rsc-references', [
        ...clientRefHelpers,
      ])
    }

    return modifiedCode
  }

  function resolveClientImports(id: string, moduleAnalysis: ModuleAnalysis): string[] {
    const resolvedImports: string[] = []
    for (const importPath of [...moduleAnalysis.importSources, ...moduleAnalysis.reExportSources]) {
      if (
        !LOCAL_IMPORT_SOURCE_REGEX.test(importPath) &&
        !matchesAliasImport(importPath, resolvedAlias)
      ) {
        continue
      }
      const resolvedImportPath = resolveImportToFilePath(importPath, id, resolvedAlias)
      if (!fs.existsSync(resolvedImportPath)) continue
      const importedAnalysis = moduleAnalysisCache.get(resolvedImportPath)
      if (importedAnalysis.topLevelUseServer) continue
      resolvedImports.push(resolvedImportPath)
    }
    return resolvedImports
  }

  function isClientEntry(filePath: string): boolean {
    try {
      return moduleAnalysisCache.get(filePath).topLevelUseClient
    } catch {
      return false
    }
  }

  function setClientEntry(filePath: string, isEntry: boolean): void {
    const file = resolveModuleCachePath(filePath)
    if (isEntry) clientEntries.add(file)
    else clientEntries.delete(file)
  }

  function isImportedByClientFile(filePath: string): boolean {
    const visited = new Set([resolveModuleCachePath(filePath)])
    for (const file of visited) {
      for (const importer of clientImporters.get(file) ?? []) {
        if (clientEntries.has(importer)) return true
        visited.add(importer)
      }
    }
    return false
  }

  function belongsInBrowser(filePath: string): boolean {
    return isClientEntry(filePath) || isImportedByClientFile(filePath)
  }

  function setClientImports(id: string, imports: readonly string[]): void {
    const importer = resolveModuleCachePath(id)
    const previous = clientImports.get(importer) ?? new Set<string>()
    const current = new Set(imports.map(resolveModuleCachePath))

    if (current.size > 0) clientImports.set(importer, current)
    else clientImports.delete(importer)

    for (const file of current) {
      const importers = clientImporters.get(file) ?? new Set<string>()
      clientImporters.set(file, importers.add(importer))
    }
    for (const file of previous.difference(current)) {
      const importers = clientImporters.get(file)
      importers?.delete(importer)
      if (importers?.size === 0) clientImporters.delete(file)
    }
    for (const file of previous) {
      if (belongsInBrowser(file)) continue
      deleteComponentType(file)
      removeTrackedClientComponent(file)
    }
  }

  function trackClientImports(id: string, moduleAnalysis: ModuleAnalysis): string[] {
    const imports = resolveClientImports(id, moduleAnalysis)
    setClientEntry(id, moduleAnalysis.topLevelUseClient)
    setClientImports(id, imports)
    return imports
  }

  function shouldRewriteImportAsClientRef(
    isClientComponent: boolean,
    importingFileIsClient: boolean,
    environmentName: string,
  ): boolean {
    return (
      isClientComponent &&
      !importingFileIsClient &&
      (environmentName === 'rsc' || environmentName === 'ssr')
    )
  }

  function collectUnknownClientRefReplacements(
    code: string,
    id: string,
    environmentName: string,
  ): {
    replacements: Array<{ start: number; end: number; replacement: string }>
    clientRefHelpers: Set<string>
  } | null {
    const importingFileIsClient = id.includes('entry-client')
    const replacements: Array<{ start: number; end: number; replacement: string }> = []
    const clientRefHelpers = new Set<string>()

    for (const imp of scanImportStatements(code)) {
      if (imp.typeOnly || imp.sideEffectOnly) continue
      if (
        !LOCAL_IMPORT_SOURCE_REGEX.test(imp.source) &&
        !matchesAliasImport(imp.source, resolvedAlias)
      ) {
        continue
      }

      const resolvedImportPath = resolveImportToFilePath(imp.source, id, resolvedAlias)
      const isClientComponent = isClientBoundaryModule(resolvedImportPath)

      if (isClientComponent) {
        setComponentType(resolvedImportPath, 'client')
        addTrackedClientComponent(resolvedImportPath)
      }

      if (
        !shouldRewriteImportAsClientRef(isClientComponent, importingFileIsClient, environmentName)
      ) {
        continue
      }

      const clientRefReplacement = buildClientReferenceReplacementFromImport(
        imp,
        clientReferenceIdForPath(resolvedImportPath),
      )
      if (clientRefReplacement.code === '') continue

      for (const helper of clientRefReplacement.helpers) clientRefHelpers.add(helper)
      replacements.push({
        start: imp.start,
        end: imp.end,
        replacement: clientRefReplacement.code,
      })
    }

    if (replacements.length === 0) return null
    return { replacements, clientRefHelpers }
  }

  function transformUnknownModuleClientRefs(
    code: string,
    id: string,
    environmentName: string,
  ): string | null {
    const collected = collectUnknownClientRefReplacements(code, id, environmentName)
    if (collected == null) return null

    let modifiedCode = code
    for (const { start, end, replacement } of collected.replacements.toSorted(
      (a, b) => b.start - a.start,
    )) {
      modifiedCode = modifiedCode.slice(0, start) + replacement + modifiedCode.slice(end)
    }

    if (collected.clientRefHelpers.size > 0) {
      modifiedCode = ensureNamedImportFromModule(modifiedCode, 'rari/runtime/rsc-references', [
        ...collected.clientRefHelpers,
      ])
    }

    const isDevMode = process.env.NODE_ENV !== 'production'
    const hasJsx =
      modifiedCode.includes('</') ||
      modifiedCode.includes('/>') ||
      JSX_TEST_REGEX.test(modifiedCode)

    if (hasJsx && isDevMode) {
      setComponentType(id, 'client')
    }

    return modifiedCode
  }

  function transformServerComponentForEnv(
    code: string,
    id: string,
    moduleAnalysis: ModuleAnalysis,
    environmentName: string,
  ): string {
    if (environmentName === 'rsc' || environmentName === 'ssr') {
      return rewriteClientImportsForServerEnvironment(
        transformServerModule(code, id, moduleAnalysis),
        id,
      )
    }

    const clientTransformedCode = transformClientModule(code, id, moduleAnalysis)
    return `// HMR acceptance for server component
if (import.meta.hot) {
  import.meta.hot.accept();
  if (typeof globalThis !== 'undefined') {
    if (!globalThis['~rari']) globalThis['~rari'] = {};
    globalThis['~rari'].serverComponents = globalThis['~rari'].serverComponents || new Set();
    globalThis['~rari'].serverComponents.add(${JSON.stringify(id)});
  }
}

${clientTransformedCode}`
  }

  function resolveModuleAnalysisForId(code: string, id: string): ModuleAnalysis {
    if (id.startsWith('\0') || id.includes('virtual:')) return analyzeModuleSource(code)
    try {
      return moduleAnalysisCache.get(id)
    } catch {
      return analyzeModuleSource(code)
    }
  }

  async function applyOptionalUseCacheTransform(
    code: string,
    id: string,
  ): Promise<{ code: string; wasTransformed: boolean }> {
    if (!options.experimental?.useCache && !options.experimental?.useCacheRemote) {
      return { code, wasTransformed: false }
    }
    const transform = await getUseCacheTransform()
    const useCacheResult = transform(code, id)
    if (useCacheResult == null || useCacheResult === '') return { code, wasTransformed: false }
    return { code: useCacheResult, wasTransformed: true }
  }

  function transformByModuleKind(
    code: string,
    id: string,
    moduleAnalysis: ModuleAnalysis,
    environmentName: string,
  ): string | null {
    if (moduleAnalysis.topLevelUseServer) {
      setComponentType(id, 'server')
      if (environmentName === 'rsc') return transformServerModule(code, id, moduleAnalysis)
      setClientImports(id, [])
      return transformClientModule(code, id, moduleAnalysis)
    }

    if (moduleAnalysis.topLevelUseClient) {
      setComponentType(id, 'client')
      addTrackedClientComponent(id)
      for (const file of trackClientImports(id, moduleAnalysis)) {
        setComponentType(file, 'client')
        addTrackedClientComponent(file)
      }
      return transformClientModuleForClient(code, id, moduleAnalysis)
    }

    if (
      environmentName !== 'rsc' &&
      environmentName !== 'ssr' &&
      (getComponentType(id) === 'client' ||
        hasTrackedClientComponent(id) ||
        isImportedByClientFile(id))
    ) {
      trackClientImports(id, moduleAnalysis)
      return transformClientModuleForClient(code, id, moduleAnalysis)
    }

    if (environmentName !== 'rsc' && environmentName !== 'ssr') setClientImports(id, [])

    if (isServerComponent(id)) {
      setComponentType(id, 'server')
      return transformServerComponentForEnv(code, id, moduleAnalysis, environmentName)
    }

    const cachedType = getComponentType(id)
    if (cachedType === 'server') {
      if (environmentName === 'rsc' || environmentName === 'ssr') {
        return rewriteClientImportsForServerEnvironment(
          transformServerModule(code, id, moduleAnalysis),
          id,
        )
      }
      return transformClientModule(code, id, moduleAnalysis)
    }
    if (cachedType === 'client') {
      return transformClientModuleForClient(code, id, moduleAnalysis)
    }

    setComponentType(id, 'unknown')
    return transformUnknownModuleClientRefs(code, id, environmentName)
  }

  const mainPlugin: Plugin = {
    name: 'rari',

    config(config: UserConfig, { command, isPreview }) {
      const isDevServer = command === 'serve' && isPreview !== true
      if (isDevServer) rariDevServer = new RariDevServer()

      // Layout owns <html>/<body>; client entry is virtual:rari-entry-client (no index.html).
      config.appType = 'custom'
      config.define ??= {}

      const existingCssModules = typeof config.css?.modules === 'object' ? config.css.modules : {}
      config.css = {
        ...config.css,
        transformer: config.css?.transformer ?? ('lightningcss' as const),
        modules: { ...existingCssModules, pattern: RARI_CSS_MODULES_PATTERN } as CSSModulesOptions,
      }

      config.resolve ??= {}
      const resolveOptions = config.resolve
      const existingDedupe = Array.isArray(resolveOptions.dedupe) ? resolveOptions.dedupe : []
      resolveOptions.dedupe = [...new Set(existingDedupe).union(new Set(['react', 'react-dom']))]

      const existingAlias = normalizeResolveAliases(resolveOptions)
      const aliasFinds = new Set(existingAlias.map(a => String(a.find)))
      const hasExactReactAlias = existingAlias.some(entry => isExactReactAliasFind(entry.find))
      try {
        resolveOptions.alias = [
          ...existingAlias,
          ...collectReactAliasAppendages(aliasFinds, hasExactReactAlias),
        ]
      } catch (err) {
        if (!isMissingPackageExportError(err)) {
          console.warn('[rari] Unexpected error configuring React aliases:', err)
        }
      }

      applyRariEnvironments(config)

      config.builder ??= {}
      config.builder.sharedPlugins = true
      config.builder.sharedConfigBuild = false

      applyRariOptimizeDeps(config)

      if (command === 'build') {
        for (const envName of ['rsc', 'ssr', 'client']) {
          const env = config.environments![envName]
          if (env.build != null) env.build.rolldownOptions ??= {}
        }
      }

      applyRariServerProxy(config, isDevServer ? rariDevServer : null)

      if (command === 'build') applyRariBuildCodeSplitting(config)

      applyRariClientBuildInput(config)

      return config
    },

    async buildStart() {
      if (this.environment.name === 'client') resetClientHeadExtras()
      if (options.experimental?.useCache || options.experimental?.useCacheRemote) {
        try {
          await getUseCacheTransform()
        } catch (error) {
          this.error(error instanceof Error ? error : new Error(String(error)))
        }
      }
    },

    configResolved(config) {
      const paths = resolvePluginPaths(config)
      resolvedAssetsDir = paths.assetsDir
      if (config.command === 'build') {
        assertSupportedOutDir(paths.projectRoot, config.environments.client.build.outDir)
        splitFrameworkChunks(config.environments.client.build)
      }
      resolvedClientOutDir = resolveClientOutDir(paths.projectRoot)
      resolvedDistRoot = resolveDistRoot(paths.projectRoot)
      Object.assign(resolvedAlias, readViteAliases(config))
    },

    async transform(code, id) {
      if (id.endsWith('.mdx')) invalidateMdxRegistryModuleCache()

      if (/\.(?:tsx?|jsx?|mts|mjs)$/.test(id) && code.includes('defineMdxComponents')) {
        const mdxTransformed = transformDefineMdxComponents({
          code,
          id,
          projectRoot:
            options.projectRoot != null && options.projectRoot !== ''
              ? options.projectRoot
              : process.cwd(),
          resolvedAlias,
        })
        if (mdxTransformed != null && mdxTransformed !== '')
          return emitTransformed(mdxTransformed, code, id)
      }

      if (!TSX_EXT_REGEX.test(id)) return null

      const originalCode = code
      const useCache = await applyOptionalUseCacheTransform(code, id)
      code = useCache.code

      const transformed = transformByModuleKind(
        code,
        id,
        resolveModuleAnalysisForId(code, id),
        this.environment.name,
      )
      if (transformed != null) return emitTransformed(transformed, originalCode, id)
      if (useCache.wasTransformed) return emitTransformed(code, originalCode, id)
      return null
    },

    async configureServer(server) {
      const rariServer = rariDevServer ?? new RariDevServer()
      setRariDevServer(server.config, rariServer)
      servedLayoutCss = readLayoutCssHrefs().join()

      const projectRoot = path.resolve(
        options.projectRoot != null && options.projectRoot !== ''
          ? options.projectRoot
          : process.cwd(),
      )
      const srcDir = path.join(projectRoot, 'src')
      await writeImageConfig(projectRoot, options, resolvedAssetsDir, resolvedClientOutDir)

      const reactDevtoolsStubFiles = new Map([
        ['/installHook.js.map', 'installHook.js'],
        ['/react_devtools_backend_compact.js.map', 'react_devtools_backend_compact.js'],
        ['/installHook.js', null],
        ['/react_devtools_backend_compact.js', null],
      ])
      server.middlewares.use((req, res, next) => {
        const pathname = pathnameFromUrl(req.url ?? '')
        if (!reactDevtoolsStubFiles.has(pathname)) {
          next()
          return
        }
        const stubFile = reactDevtoolsStubFiles.get(pathname)
        res.statusCode = 200
        res.setHeader('Cache-Control', 'no-store')
        if (stubFile != null) {
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              version: 3,
              file: stubFile,
              sources: [stubFile],
              sourcesContent: ['/* react-devtools extension stub */'],
              names: [],
              mappings: 'AAAA',
            }),
          )
          return
        }
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
        res.end('/* react-devtools extension stub */\n')
      })

      const discoverAndRegisterComponents = async () => {
        try {
          const builder = new ServerComponentBuilder(projectRoot, {
            outDir: resolvedDistRoot,
            clientOutDir: resolvedClientOutDir,
            rscDir: 'server',
            manifestPath: 'server/manifest.json',
            serverConfigPath: 'server/config.json',
            alias: resolvedAlias,
            assetsDir: resolvedAssetsDir,
            csp: options.csp,
            cacheControl: options.cacheControl,
            cache: options.cache,
            action: options.action,
            jsPoolSize: options.jsPoolSize,
            origin: options.origin,
            htmlLimitedBots: options.htmlLimitedBots,
            experimental: options.experimental,
            moduleAnalysisCache,
          })

          builder.setViteBuilder(
            await getOrCreateViteEmitBuilder({
              root: projectRoot,
              configFile: server.config.configFile,
              logLevel: 'error',
            }),
          )

          devServerComponentBuilder = builder

          hmrCoordinator ??= new HMRCoordinator(builder, rariServer)

          if (fs.existsSync(srcDir)) {
            const scanResult = scanDirectory(srcDir, builder, Object.values(resolvedAlias))

            if (scanResult.serverComponentPaths.length > 0) {
              server.ws.send({
                type: 'custom',
                event: 'rari:server-components-registry',
                data: { serverComponents: scanResult.serverComponentPaths },
              })
            }
          }

          const components = await builder.getTransformedComponentsForDevelopment()

          const baseUrl = await rariServer.waitForUrl(SERVER_START_TIMEOUT_MS)
          if (baseUrl == null) {
            console.error('[rari] The rari server is not running, skipped registering components')
            return
          }

          await Promise.all(
            components.map(async component => {
              try {
                const isAppRouterComponent = component.id.startsWith('app/')
                if (isAppRouterComponent) return

                if (component.isAction) return

                const registerResponse = await fetch(`${baseUrl}/_rari/register`, {
                  method: 'POST',
                  headers: rariServer.requestHeaders,
                  body: JSON.stringify({
                    component_id: component.id,
                    component_code: component.code,
                  }),
                })

                if (!registerResponse.ok) {
                  const errorText = await registerResponse.text()
                  throw new Error(`HTTP ${registerResponse.status}: ${errorText}`)
                }
              } catch (error) {
                console.error(
                  `[rari] Runtime: Failed to register component ${component.id}:`,
                  errorMessage(error, String(error)),
                )
              }
            }),
          )
        } catch (error) {
          console.error(
            '[rari] Runtime: Component discovery failed:',
            errorMessage(error, String(error)),
          )
        }
      }

      const ensureClientComponentsRegistered = async (baseUrl: string) => {
        try {
          const clientComponentFiles = getKnownClientComponentPaths()

          await Promise.all(
            [...clientComponentFiles].map(async componentPath => {
              const relativePath = path.relative(process.cwd(), componentPath)
              const componentName = path.basename(componentPath).replace(EXTENSION_REGEX, '')

              try {
                await fetch(`${baseUrl}/_rari/register-client`, {
                  method: 'POST',
                  headers: rariServer.requestHeaders,
                  body: JSON.stringify({
                    component_id: componentName,
                    file_path: relativePath,
                    export_name: 'default',
                  }),
                })
              } catch (error) {
                console.error(
                  `[rari] Runtime: Failed to pre-register client component ${componentName}:`,
                  error,
                )
              }
            }),
          )
        } catch (error) {
          console.error('[rari] Runtime: Failed to pre-register client components:', error)
        }
      }

      const startRustServer = async (vitePort: number) => {
        const { getBinaryPath, getInstallationInstructions } = await import('@/cli/platform')

        let binaryPath: string
        try {
          binaryPath = getBinaryPath()
        } catch (error) {
          console.error('rari binary not found')
          console.error(`   ${errorMessage(error, String(error))}`)
          console.error(getInstallationInstructions())
          rariServer.close()
          return
        }

        const serverPort = getRequestedServerPort() ?? 0

        const origin = options.origin?.trim().replace(/\/+$/, '')
        const envOrigin = process.env.RARI_ORIGIN?.trim().replace(/\/+$/, '')
        const layoutCssHrefs = collectLayoutCssDevHrefs(projectRoot, resolvedAlias)

        const args = [
          '--mode',
          'development',
          '--port',
          serverPort.toString(),
          '--host',
          '127.0.0.1',
        ]

        const serverUrl = await rariServer.start(binaryPath, args, {
          cwd: projectRoot,
          env: {
            ...process.env,
            RUST_LOG:
              process.env.RUST_LOG != null && process.env.RUST_LOG !== ''
                ? process.env.RUST_LOG
                : 'error',
            RARI_VITE_PORT: vitePort.toString(),
            ...(layoutCssHrefs.length > 0 ? { RARI_DEV_LAYOUT_CSS: layoutCssHrefs.join(',') } : {}),
            // Dev starts the binary before config.json is written; pass pool size / origin / bots via env.
            ...(options.jsPoolSize != null &&
            (process.env.RARI_JS_POOL_SIZE == null || process.env.RARI_JS_POOL_SIZE === '')
              ? { RARI_JS_POOL_SIZE: String(options.jsPoolSize) }
              : {}),
            ...(origin != null && origin !== '' && (envOrigin == null || envOrigin === '')
              ? { RARI_ORIGIN: origin }
              : {}),
            ...(options.htmlLimitedBots != null &&
            (process.env.RARI_HTML_LIMITED_BOTS == null ||
              process.env.RARI_HTML_LIMITED_BOTS === '')
              ? { RARI_HTML_LIMITED_BOTS: options.htmlLimitedBots }
              : {}),
          },
        })

        if (serverUrl == null) return
        await discoverAndRegisterComponents()
        await ensureClientComponentsRegistered(serverUrl)
      }

      const handleServerComponentHMR = async (filePath: string) => {
        try {
          if (!isServerComponent(filePath)) return

          if (devServerComponentBuilder == null) await discoverAndRegisterComponents()

          const builder = devServerComponentBuilder
          if (builder == null) return

          const code = moduleAnalysisCache.getSource(filePath)
          builder.addServerComponent(filePath, code)

          const affectedFiles = walkImporters(builder.getImportGraph(), [filePath])
          affectedFiles.add(filePath)
          const components = await builder.getTransformedComponentsForDevelopment(file =>
            affectedFiles.has(file),
          )

          if (components.length === 0) return

          const baseUrl = await rariServer.waitForUrl(SERVER_START_TIMEOUT_MS)
          if (baseUrl == null) {
            console.error('[rari] The rari server is not running, skipped registering components')
            return
          }

          await Promise.all(
            components.map(async component => {
              try {
                const registerResponse = await fetch(`${baseUrl}/_rari/register`, {
                  method: 'POST',
                  headers: rariServer.requestHeaders,
                  body: JSON.stringify({
                    component_id: component.id,
                    component_code: component.code,
                  }),
                })

                if (!registerResponse.ok) {
                  const errorText = await registerResponse.text()
                  throw new Error(`HTTP ${registerResponse.status}: ${errorText}`)
                }
              } catch (error) {
                console.error(
                  '[rari] Failed to register component',
                  `${component.id}:`,
                  errorMessage(error, String(error)),
                )
              }
            }),
          )
        } catch (error) {
          console.error(
            '[rari] Targeted HMR failed for',
            `${filePath}:`,
            errorMessage(error, String(error)),
          )
        }
      }

      ensureHmrReady = async () => {
        if (devServerComponentBuilder == null) await discoverAndRegisterComponents()
      }

      const startRustServerForVite = () => {
        const address = server.httpServer?.address()
        const vitePort =
          address != null && typeof address === 'object' ? address.port : server.config.server.port
        startRustServer(vitePort).catch((error: unknown) => {
          console.error('[rari] Failed to start Rust server:', error)
        })
      }

      if (server.httpServer == null) startRustServerForVite()
      else server.httpServer.once('listening', startRustServerForVite)

      const createDevProxyMiddleware =
        (isDocumentRequestFor: typeof isDocumentHtmlRequest): Connect.NextHandleFunction =>
        (req, res, next) => {
          void (async () => {
            const acceptHeader = req.headers.accept
            const method = req.method ?? 'GET'
            const url = req.url ?? ''
            const pathname = pathnameFromUrl(url)
            const isRscRequest =
              acceptHeader != null &&
              acceptHeader !== '' &&
              acceptHeader.includes('text/x-component')
            const isDocumentRequest = isDocumentRequestFor(method, acceptHeader, pathname)

            if (shouldSkipDevProxy(isRscRequest, isDocumentRequest, url, pathname)) {
              next()
              return
            }

            const serverUrl = await rariServer.waitForUrl(SERVER_START_TIMEOUT_MS)
            if (serverUrl == null) {
              console.error(
                `[rari] Rust server not ready, cannot proxy ${isRscRequest ? 'RSC' : 'HTML'} request`,
              )
              if (!res.headersSent) {
                res.statusCode = 503
                res.end('Server not ready')
              }
              return
            }

            try {
              const headers = copyProxyRequestHeaders(req.headers, new URL(serverUrl).port)
              const hasBody = method !== 'GET' && method !== 'HEAD'
              const body = hasBody
                ? await readRequestBodyAsBlob(req, PROXY_BODY_MAX_BYTES)
                : undefined
              const response = await fetch(`${serverUrl}${url}`, {
                method,
                headers,
                ...(body != null ? { body } : {}),
              })
              res.statusCode = response.status
              response.headers.forEach((value, key) => {
                if (key.toLowerCase() !== 'content-encoding') res.setHeader(key, value)
              })
              await streamProxyResponseBody(response, res, method)
            } catch (error) {
              handleDevProxyError(error, res, isRscRequest)
            }
          })()
        }

      server.middlewares.use(createDevProxyMiddleware(isDocumentHtmlRequest))

      server.watcher.on('change', filePath => {
        void (async () => {
          if (!TSX_EXT_REGEX.test(filePath)) return
          if (!isPathInside(filePath, srcDir)) return
          if (filePath.includes('/dist/') || filePath.includes('\\dist\\')) return

          deleteComponentType(filePath)
          removeTrackedClientComponent(filePath)
          moduleAnalysisCache.invalidate(filePath)

          if (isAppRouterSpecialRouteFile(filePath)) {
            return
          }

          if (isServerComponent(filePath)) {
            server.ws.send({
              type: 'custom',
              event: 'rari:register-server-component',
              data: { filePath },
            })
            await handleServerComponentHMR(filePath)
          }
        })()
      })

      server.middlewares.use('/api/vite/hmr-transform', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('Method Not Allowed')
          return
        }

        void (async () => {
          try {
            const body = await readRequestText(req)
            const bodyRecord = parseJsonRecord(body)
            const filePath =
              bodyRecord && typeof bodyRecord.filePath === 'string'
                ? bodyRecord.filePath
                : undefined

            if (filePath == null || filePath === '') {
              res.statusCode = 400
              res.end(JSON.stringify({ error: 'filePath is required' }))
              return
            }

            await handleServerComponentHMR(filePath)

            res.statusCode = 200
            res.setHeader('Content-Type', 'application/json')
            res.end(
              JSON.stringify({
                success: true,
                filePath,
                message: 'Component transformation completed',
              }),
            )
          } catch (error) {
            res.statusCode = 500
            res.setHeader('Content-Type', 'application/json')
            res.end(
              JSON.stringify({
                success: false,
                error: errorMessage(error, String(error)),
              }),
            )
          }
        })()
      })

      const cliPid = parseProcessId(process.env[DEV_CLI_PID_ENV])
      const stopWatchingCli =
        cliPid == null
          ? null
          : watchProcess(cliPid, () => {
              process.kill(process.pid, 'SIGTERM')
            })

      server.httpServer?.on('close', () => {
        stopWatchingCli?.()
        rariServer.close()
        clearViteEmitBuilder(projectRoot)
        if (devServerComponentBuilder != null) {
          devServerComponentBuilder.setViteBuilder(null)
          devServerComponentBuilder = null
        }

        if (hmrCoordinator) {
          hmrCoordinator.dispose()
          hmrCoordinator = null
        }
      })

      return () => {
        server.middlewares.use(createDevProxyMiddleware(isWildcardDocumentRequest))
      }
    },

    async resolveId(id, importer) {
      const virtualId = resolveVirtualModuleId(id)
      if (virtualId != null) return virtualId

      if (
        id === 'react-server-dom-webpack/client' ||
        id === 'react-server-dom-webpack/client.browser'
      )
        return 'virtual:react-flight-client.ts'

      if (importer != null && importer !== '' && importer.startsWith('virtual:')) {
        const resolved = resolveVirtualRelativeImport(id, importer)
        if (resolved != null) {
          const runtimePath = toPosixPath(resolved)
          const viteResolved = await this.resolve(runtimePath, importer, { skipSelf: true })
          return viteResolved?.id ?? runtimePath
        }
      }

      return tryResolveProductionServerComponent(id, isServerComponent)
    },

    async load(id) {
      if (TSX_EXT_REGEX.test(id) && this.environment.name === 'client') {
        try {
          const analysis = moduleAnalysisCache.get(id)
          if (analysis.topLevelUseServer) {
            return transformClientModule(moduleAnalysisCache.getSource(id), id, analysis)
          }
        } catch {
          // File doesn't exist or can't be read
        }
      }

      const virtual = await loadNamedVirtualModule(id, {
        buildMdxRegistryModule,
        resolveProjectRoot: () =>
          options.projectRoot != null && options.projectRoot !== ''
            ? options.projectRoot
            : process.cwd(),
        viteRoot: this.environment.config.root,
        isDevServer: this.environment.mode === 'dev',
        resolvedAlias,
        moduleAnalysisCache,
        getKnownClientComponentPaths,
        images: options.images,
      })
      if (virtual !== undefined) return virtual

      const projectRoot =
        options.projectRoot != null && options.projectRoot !== ''
          ? options.projectRoot
          : process.cwd()
      return tryLoadSafeMjsFile(id, projectRoot) ?? undefined
    },

    async handleHotUpdate({ file, server }) {
      clearFileResolverCache()

      if (file.endsWith('.mdx')) invalidateMdxRegistryModuleCache()

      const isReactFile = TSX_EXT_REGEX.test(file)

      if (!isReactFile) return undefined

      deleteComponentType(file)
      removeTrackedClientComponent(file)
      moduleAnalysisCache.invalidate(file)
      setClientEntry(file, isClientEntry(file))
      invalidateMdxRegistryModuleCache()

      if (file.includes('/dist/') || file.includes('\\dist\\')) return []

      const componentType = hmrCoordinator?.detectComponentType(file) ?? 'unknown'

      if (isAppRouterSpecialRouteFile(file)) {
        return []
      }

      if (componentType === 'client') return undefined

      if (componentType === 'server') {
        if (hmrCoordinator) await hmrCoordinator.handleServerComponentUpdate(file, server)

        return []
      }

      return undefined
    },

    async hotUpdate(
      // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
      this: { environment: { name: string } },
      // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
      ctx: { type: 'create' | 'update' | 'delete'; file: string; server: ViteDevServer },
    ) {
      if (this.environment.name !== 'client') return undefined
      const { type, file, server } = ctx
      if (!TSX_EXT_REGEX.test(file)) return undefined
      if (file.includes('/dist/') || file.includes('\\dist\\')) return undefined

      clearFileResolverCache()
      if (file.endsWith('.mdx')) invalidateMdxRegistryModuleCache()
      deleteComponentType(file)
      removeTrackedClientComponent(file)
      moduleAnalysisCache.invalidate(file)
      setClientEntry(file, isClientEntry(file))
      if (type === 'delete' || !belongsInBrowser(file)) setClientImports(file, [])
      hmrCoordinator?.updateClientCode(file, server)

      if (isAppRouterSpecialRouteFile(file)) {
        if (type === 'delete') {
          await reloadForDeletedAppRouterFile(file, server)
          return undefined
        }
        const rebuilt = !isClientEntry(file) && (await rebuildAppRouterFile(file, server))
        return rebuilt ? [] : undefined
      }

      const componentType = hmrCoordinator?.detectComponentType(file) ?? 'unknown'
      if (componentType === 'server' && hmrCoordinator) {
        await hmrCoordinator.handleServerComponentUpdate(file, server)
        return belongsInBrowser(file) ? undefined : []
      }

      return undefined
    },

    generateBundle(_options, bundle) {
      if (this.environment.name !== 'client') return

      const head = buildClientHeadFromBundle(bundle)

      this.emitFile({
        type: 'asset',
        fileName: CLIENT_HEAD_FILE,
        source: head,
      })
    },

    async writeBundle() {
      const projectRoot =
        options.projectRoot != null && options.projectRoot !== ''
          ? options.projectRoot
          : process.cwd()
      await writeImageConfig(projectRoot, options, resolvedAssetsDir, resolvedClientOutDir)
    },
  }

  const serverBuildPlugin = createServerBuildPlugin({
    ...options.serverBuild,
    csp: options.csp,
    cacheControl: options.cacheControl,
    cache: options.cache,
    action: options.action,
    jsPoolSize: options.jsPoolSize,
    origin: options.origin,
    htmlLimitedBots: options.htmlLimitedBots,
    experimental: options.experimental,
    moduleAnalysisCache,
    mdx: options.mdx,
  })

  const plugins: Plugin[] = [...createReactRefreshPlugins()]

  if (options.compiler != null && options.compiler !== false)
    plugins.push(createReactCompilerPlugin(options.compiler))

  const projectRoot =
    options.projectRoot != null && options.projectRoot !== '' ? options.projectRoot : process.cwd()
  const fontPlugin = loadFontPlugin(projectRoot)

  plugins.push(
    mainPlugin,
    createLayoutCssPlugin(resolvedAlias),
    createStaticImagePlugin(),
    createMovedFontImportGuard(),
    ...(fontPlugin ? [fontPlugin] : []),
    serverBuildPlugin,
    createFindSourceMapURLPlugin(projectRoot),
  )

  if (options.proxy !== false) plugins.push(rariProxy(options.proxy ?? {}))

  if (options.router !== false) plugins.push(rariRouter(options.router ?? {}))

  return toRariPlugins(plugins)
}

export function defineRariConfig(
  config: UserConfig & { readonly plugins?: readonly RariPlugin[] },
): UserConfig {
  return {
    ...config,
    plugins: [rari(), ...(config.plugins ?? [])],
  }
}

export type { RariPlugin } from './plugin/types'

export type Request = globalThis.Request
export type Response = globalThis.Response

export type {
  ServerActionConfig,
  ServerCacheConfig,
  ServerCacheControlConfig,
  ServerCacheLayerConfig,
  ServerConfig,
  ServerCSPConfig,
  ServerUseCacheConfig,
} from './server/config'

export type { RariCompilerOption, ReactCompilerOptions } from './transform/react-compiler'
// oxlint-disable-next-line typescript/no-useless-empty-export side-effect import of ambient declarations
export type {} from '@/ambient'

export { rariProxy } from '@/proxy/build/vite-plugin'

export type { ProxyPluginOptions } from '@/proxy/build/vite-plugin'

export type {
  CookieOptions,
  ProxyConfig,
  ProxyFunction,
  ProxyMatcher,
  ProxyModule,
  ProxyResult,
  RariFetchEvent,
  RariURL,
  RequestCookies,
  ResponseCookies,
} from '@/proxy/http/types'

export type { ApiRouteHandlers, RouteContext, RouteHandler } from '@/router/build/api-routes'

export { ApiResponse } from '@/router/build/api-routes'

export {
  clearPropsCache,
  clearPropsCacheForComponent,
  extractMetadata,
  extractServerProps,
  extractServerPropsWithCache,
  extractStaticParams,
  hasServerSideDataFetching,
} from '@/router/build/props-extractor'

export type {
  MetadataResult,
  ServerSidePropsResult,
  StaticParamsResult,
} from '@/router/build/props-extractor'

export { generateAppRouteManifest } from '@/router/build/routes'

export type {
  AppRouteEntry,
  AppRouteManifest,
  AppRouteMatch,
  ErrorEntry,
  ErrorProps,
  GenerateMetadata,
  GenerateStaticParams,
  LayoutEntry,
  LayoutProps,
  LoadingEntry,
  NotFoundEntry,
  PageProps,
  RouteSegment,
  RouteSegmentType,
  TemplateEntry,
} from '@/router/build/types'

export type { Metadata } from '@/router/build/types'

export { rariRouter } from '@/router/build/vite-plugin'

export type {
  Robots,
  RobotsRule,
  Sitemap,
  SitemapEntry,
  SitemapImage,
  SitemapVideo,
} from '@/router/metadata/types'
