import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { patchBrowserClientForFormActions } from '../../packages/rari/src/shared/patch-flight-browser-client.ts'
import { isRecord } from '../../packages/rari/src/shared/utils/type-guards.ts'
import { patchFizzNodeForRari } from './patch-fizz-node.ts'
import { assertExternalsRewritten, rewriteExternalRequires } from './rewrite-external-requires.ts'

const require = createRequire(import.meta.url)
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '../..')
const OUT_DIR = path.join(ROOT, 'crates/rari/src/runtime/ext/rari/react/vendor')

function resolveReactCjs(pkg: string, cjsFile: string): string {
  const pkgJson = require.resolve(`${pkg}/package.json`)
  const pkgDir = path.dirname(pkgJson)
  return path.join(pkgDir, 'cjs', `${cjsFile}.production.js`)
}

const VENDORED_PACKAGES = ['react', 'react-dom', 'react-server-dom-webpack'] as const

function readVendoredPackageVersions(): Record<string, string> {
  const versions: Record<string, string> = {}
  for (const pkg of VENDORED_PACKAGES) {
    const pkgJsonPath = require.resolve(`${pkg}/package.json`)
    const parsed: unknown = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'))
    if (!isRecord(parsed) || typeof parsed.version !== 'string')
      throw new Error(`Missing version field in ${pkgJsonPath}`)
    versions[pkg] = parsed.version
  }
  return versions
}

const VENDORED_VERSIONS = readVendoredPackageVersions()

function patchBrowserClientForFormActionsFromDisk(browserSource: string): string {
  const edgePath = resolveReactCjs(
    'react-server-dom-webpack',
    'react-server-dom-webpack-client.edge',
  )
  const edgeSource = fs.readFileSync(edgePath, 'utf-8')
  return patchBrowserClientForFormActions(browserSource, edgeSource)
}

interface BundleEntry {
  readonly name: string
  readonly cjsFile?: string
  readonly source?: string
  readonly namedExports?: readonly string[]
  readonly banner?: string
  readonly externals?: Readonly<Record<string, string>>
  readonly shimDescription?: string
  readonly patchCjsSource?: (source: string) => string
}

const NODE_BUILTINS_SHIM = 'ext:rari/react/vendor/react-dom-server-node-builtins.js'

function createNodeBuiltinsShimSource(): string {
  return `import { core } from 'ext:core/mod.js';

const loadAsyncHooks = core.createLazyLoader('node:async_hooks');
const loadCrypto = core.createLazyLoader('node:crypto');
const loadStream = core.createLazyLoader('node:stream');

export const TextEncoder = globalThis.TextEncoder;

export function byteLengthUtf8(string) {
  return core.byteLength(string);
}

export const AsyncLocalStorage =
  globalThis['~rari']?.requestStorage?.constructor ?? loadAsyncHooks().AsyncLocalStorage;

export function createHash(...args) {
  return loadCrypto().createHash(...args);
}

export class Readable {
  constructor(...args) {
    return new (loadStream().Readable)(...args);
  }
}
`
}

function createReactDomShimSource(): string {
  // Must match react-dom.production.js Internals so Flight Hint (`H`) rows and
  // react-dom-server can share one `.d` dispatcher.
  return `function noop() {}

const Internals = {
  d: {
    f: noop,
    r() {
      throw new Error(
        'The current dispatcher does not support this form action operation.',
      )
    },
    D: noop,
    C: noop,
    L: noop,
    m: noop,
    X: noop,
    S: noop,
    M: noop,
  },
  p: 0,
  findDOMNode: null,
}

const REACT_RECOVERABLE_TYPE = Symbol.for('react.recoverable')

function getCrossOriginStringAs(as, input) {
  if (as === 'font') return ''
  if (typeof input === 'string') return input === 'use-credentials' ? input : ''
}

/** SSR-relevant: marks work that should only run in the browser. */
export function browser(reason) {
  return { $$typeof: REACT_RECOVERABLE_TYPE, _reason: reason }
}

/** Client-only: no DOM during SSR module evaluation. */
export function createPortal() {
  return null
}

/** Forwards to Internals.d (Fizz installs real hint emitters). */
export function preload(href, options) {
  if (
    typeof href === 'string' &&
    typeof options === 'object' &&
    options !== null &&
    typeof options.as === 'string'
  ) {
    const as = options.as
    const crossOrigin = getCrossOriginStringAs(as, options.crossOrigin)
    Internals.d.L(href, as, {
      crossOrigin,
      integrity: typeof options.integrity === 'string' ? options.integrity : undefined,
      nonce: typeof options.nonce === 'string' ? options.nonce : undefined,
      type: typeof options.type === 'string' ? options.type : undefined,
      fetchPriority:
        typeof options.fetchPriority === 'string' ? options.fetchPriority : undefined,
      referrerPolicy:
        typeof options.referrerPolicy === 'string' ? options.referrerPolicy : undefined,
      imageSrcSet: typeof options.imageSrcSet === 'string' ? options.imageSrcSet : undefined,
      imageSizes: typeof options.imageSizes === 'string' ? options.imageSizes : undefined,
      media: typeof options.media === 'string' ? options.media : undefined,
    })
  }
}

export function preloadModule(href, options) {
  if (typeof href !== 'string') return
  if (options) {
    const crossOrigin = getCrossOriginStringAs(options.as, options.crossOrigin)
    Internals.d.m(href, {
      as: typeof options.as === 'string' && options.as !== 'script' ? options.as : undefined,
      crossOrigin,
      integrity: typeof options.integrity === 'string' ? options.integrity : undefined,
      nonce: typeof options.nonce === 'string' ? options.nonce : undefined,
      fetchPriority:
        typeof options.fetchPriority === 'string' ? options.fetchPriority : undefined,
    })
  } else {
    Internals.d.m(href)
  }
}

export function preinit(href, options) {
  if (typeof href !== 'string' || !options || typeof options.as !== 'string') return
  const as = options.as
  const crossOrigin = getCrossOriginStringAs(as, options.crossOrigin)
  const integrity = typeof options.integrity === 'string' ? options.integrity : undefined
  const fetchPriority =
    typeof options.fetchPriority === 'string' ? options.fetchPriority : undefined
  if (as === 'style') {
    Internals.d.S(href, typeof options.precedence === 'string' ? options.precedence : undefined, {
      crossOrigin,
      integrity,
      fetchPriority,
    })
  } else if (as === 'script') {
    Internals.d.X(href, {
      crossOrigin,
      integrity,
      fetchPriority,
      nonce: typeof options.nonce === 'string' ? options.nonce : undefined,
    })
  }
}

export function preinitModule(href, options) {
  if (typeof href !== 'string') return
  if (typeof options === 'object' && options !== null) {
    if (options.as == null || options.as === 'script') {
      const crossOrigin = getCrossOriginStringAs(options.as, options.crossOrigin)
      Internals.d.M(href, {
        crossOrigin,
        integrity: typeof options.integrity === 'string' ? options.integrity : undefined,
        nonce: typeof options.nonce === 'string' ? options.nonce : undefined,
        fetchPriority:
          typeof options.fetchPriority === 'string' ? options.fetchPriority : undefined,
      })
    }
  } else if (options == null) {
    Internals.d.M(href)
  }
}

export const __DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE = Internals

export default {
  browser,
  createPortal,
  preload,
  preloadModule,
  preinit,
  preinitModule,
  __DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: Internals,
}`
}

const entries: BundleEntry[] = [
  {
    name: 'react',
    cjsFile: resolveReactCjs('react', 'react'),
    namedExports: [
      'Activity',
      'Children',
      'Component',
      'Fragment',
      'Profiler',
      'PureComponent',
      'StrictMode',
      'Suspense',
      'ViewTransition',
      'addTransitionType',
      'cache',
      'cloneElement',
      'createContext',
      'createElement',
      'createRef',
      'forwardRef',
      'isValidElement',
      'lazy',
      'memo',
      'startTransition',
      'use',
      'useActionState',
      'useCallback',
      'useContext',
      'useDebugValue',
      'useDeferredValue',
      'useEffect',
      'useEffectEvent',
      'useId',
      'useImperativeHandle',
      'useInsertionEffect',
      'useLayoutEffect',
      'useMemo',
      'useOptimistic',
      'useReducer',
      'useRef',
      'useState',
      'useSyncExternalStore',
      'useTransition',
      'version',
      // Internals required by react-dom / react-dom/server to share a single
      // React instance (hook dispatcher + shared internals live here).
      '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE',
      '__COMPILER_RUNTIME',
    ],
  },
  {
    name: 'react-server',
    cjsFile: path.join(
      path.dirname(require.resolve('react/package.json')),
      'react.react-server.js',
    ),
    namedExports: [
      'Children',
      'Fragment',
      'Profiler',
      'StrictMode',
      'Suspense',
      'ViewTransition',
      'cache',
      'cloneElement',
      'createContext',
      'createElement',
      'createRef',
      'forwardRef',
      'isValidElement',
      'lazy',
      'memo',
      'startTransition',
      'use',
      'useId',
      'version',
      '__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE',
    ],
  },
  {
    name: 'react-jsx-runtime',
    cjsFile: resolveReactCjs('react', 'react-jsx-runtime'),
    namedExports: ['Fragment', 'jsx', 'jsxs'],
    externals: { react: 'ext:rari/react/vendor/react.js' },
  },
  {
    name: 'react-compiler-runtime',
    cjsFile: resolveReactCjs('react', 'react-compiler-runtime'),
    namedExports: ['c'],
    externals: { react: 'ext:rari/react/vendor/react.js' },
  },
  {
    name: 'react-dom-server',
    cjsFile: resolveReactCjs('react-dom', 'react-dom-server.browser'),
    namedExports: [
      'renderToReadableStream',
      'renderToString',
      'renderToStaticMarkup',
      'resume',
      'version',
    ],
    // Share one React + react-dom Internals instance with Flight client / SSR
    // client components so Fizz can install Hint dispatchers on Internals.d
    // that processFullBinaryRow (H rows) will call.
    externals: {
      'react': 'ext:rari/react/vendor/react.js',
      'react-dom': 'ext:rari/react/vendor/react-dom.js',
    },
  },
  {
    name: 'react-dom-server-node',
    cjsFile: resolveReactCjs('react-dom', 'react-dom-server.node'),
    patchCjsSource: patchFizzNodeForRari,
    namedExports: ['renderToPipeableStream', 'renderToReadableStream', 'version'],
    externals: {
      'react': 'ext:rari/react/vendor/react.js',
      'react-dom': 'ext:rari/react/vendor/react-dom.js',
      'util': NODE_BUILTINS_SHIM,
      'crypto': NODE_BUILTINS_SHIM,
      'async_hooks': NODE_BUILTINS_SHIM,
      'stream': NODE_BUILTINS_SHIM,
    },
  },
  {
    name: 'react-dom-server-node-builtins',
    source: createNodeBuiltinsShimSource(),
    shimDescription: 'Lazy Node built-ins for the react-dom-server Node build',
  },
  {
    name: 'react-dom',
    source: createReactDomShimSource(),
    shimDescription: 'SSR shim for bare react-dom imports from client components',
  },
  {
    name: 'react-server-dom-webpack-client',
    cjsFile: resolveReactCjs('react-server-dom-webpack', 'react-server-dom-webpack-client.browser'),
    patchCjsSource: patchBrowserClientForFormActionsFromDisk,
    namedExports: [
      'createFromFetch',
      'createFromReadableStream',
      'createServerReference',
      'createTemporaryReferenceSet',
      'encodeReply',
    ],
    // Stub out webpack-specific module loading since we're bundling to a single ESM file
    banner: `
// Stub webpack's module loading system (not needed in our bundled ESM context)
globalThis.__rari_rsc_require__ = function(id) {
  // Module resolution is handled by our SSR module registry
  const ssrModules = globalThis['~rari']?.ssrModules || {};
  return ssrModules[id] || {};
};
globalThis.__rari_rsc_require__.u = function(chunkId) {
  // Chunk loading not needed - everything is bundled
  return '';
};
`,
    externals: {
      'react': 'ext:rari/react/vendor/react.js',
      'react-dom': 'ext:rari/react/vendor/react-dom.js',
    },
  },
  {
    name: 'react-server-dom-webpack-server',
    cjsFile: resolveReactCjs('react-server-dom-webpack', 'react-server-dom-webpack-server.node'),
    namedExports: [
      'renderToPipeableStream',
      'renderToReadableStream',
      'createTemporaryReferenceSet',
      'decodeReply',
      'decodeAction',
      'decodeFormState',
      'registerServerReference',
      'registerClientReference',
      'createClientModuleProxy',
    ],
    // Stub out webpack's chunk/module loading since we provide our own module registry
    banner: `
// Stub rari chunk/module loading (not needed in our bundled context)
globalThis.__rari_chunk_load__ = function(chunkId) {
  return Promise.resolve();
};
globalThis.__rari_rsc_require__ = function(id) {
  const ssrModules = globalThis['~rari']?.ssrModules || {};
  return ssrModules[id] || {};
};
`,
    externals: {
      react: 'ext:rari/react/vendor/react-server.js',
      util: NODE_BUILTINS_SHIM,
      crypto: NODE_BUILTINS_SHIM,
      async_hooks: NODE_BUILTINS_SHIM,
      stream: NODE_BUILTINS_SHIM,
    },
  },
]

function createEntrySource(entry: BundleEntry): { source: string; tempPath?: string } {
  if (entry.cjsFile == null || entry.cjsFile === '')
    throw new Error(`Entry ${entry.name} is missing cjsFile`)

  const lines: string[] = []

  lines.push(`globalThis.process = globalThis.process || { env: { NODE_ENV: 'production' } };`)
  lines.push(`if (!globalThis.process.env) globalThis.process.env = {};`)
  lines.push(`globalThis.process.env.NODE_ENV = 'production';`)
  lines.push('')

  let importPath = entry.cjsFile.replace(/\\/g, '/')
  let tempPath: string | undefined
  if (entry.patchCjsSource) {
    const patchedPath = path.join(OUT_DIR, `.tmp-${entry.name}.cjs`)
    const patchedSource = entry.patchCjsSource(fs.readFileSync(entry.cjsFile, 'utf-8'))
    fs.writeFileSync(patchedPath, patchedSource, 'utf-8')
    importPath = patchedPath.replace(/\\/g, '/')
    tempPath = patchedPath
  }

  lines.push(`import * as __mod from '${importPath}';`)
  lines.push('')

  if (entry.namedExports) {
    const names = entry.namedExports.join(', ')
    lines.push(`const { ${names} } = __mod;`)
    lines.push(`export { ${names} };`)
  } else {
    lines.push(`export * from '${importPath}';`)
  }

  lines.push(`export default __mod;`)

  return { source: lines.join('\n'), tempPath }
}

function createVendorHeader(entry: BundleEntry): string {
  const kind =
    entry.source != null && entry.source !== ''
      ? (entry.shimDescription ?? 'ESM shim')
      : `Auto-generated ESM bundle of React ${entry.name} (production)`

  const sources = VENDORED_PACKAGES.map(pkg => `${pkg}@${VENDORED_VERSIONS[pkg]}`).join(', ')

  return [
    `/**`,
    ` * ${kind}.`,
    ` * Source: ${sources}`,
    ` * Generated by: tools/bundle-react-esm/bundle.ts`,
    ` *`,
    ` * Do not edit manually. Re-generate with:`,
    ` *   just bundle-react-esm`,
    ` */`,
    '',
  ].join('\n')
}

function writeVendorBundle(entry: BundleEntry, body: string): void {
  const outPath = path.join(OUT_DIR, `${entry.name}.js`)
  const header = createVendorHeader(entry)
  const finalCode = entry.banner != null && entry.banner !== '' ? `${entry.banner}\n${body}` : body

  fs.writeFileSync(outPath, header + finalCode, 'utf-8')
  const sizeKb = (Buffer.byteLength(finalCode) / 1024).toFixed(1)
  console.log(`  ${entry.name}.js (${sizeKb} KB)`)
}

function bundleShimEntry(entry: BundleEntry): void {
  if (entry.source == null || entry.source === '')
    throw new Error(`Entry ${entry.name} is missing source`)

  writeVendorBundle(entry, entry.source)
}

async function bundleCjsEntry(entry: BundleEntry): Promise<void> {
  const virtualId = `\0virtual:${entry.name}`
  const { source: entrySource, tempPath } = createEntrySource(entry)

  const externalPatterns: (string | RegExp)[] = [/^node:/]

  const resolveOverrides: Record<string, string> = {}
  if (entry.externals) {
    for (const [pkg, target] of Object.entries(entry.externals)) {
      externalPatterns.push(new RegExp(`^${pkg}$`), new RegExp(`^${pkg}/`))
      resolveOverrides[pkg] = target
    }
  }

  try {
    const result = await build({
      input: virtualId,
      platform: 'neutral',
      write: false,
      external: externalPatterns,
      output: {
        format: 'esm',
        minify: true,
        exports: 'named',
      },
      resolve: {
        conditionNames: ['production', 'default'],
      },
      plugins: [
        {
          name: 'virtual-entry',
          resolveId(source) {
            if (source === virtualId) return source
            for (const [pkg, target] of Object.entries(resolveOverrides)) {
              if (source === pkg || source.startsWith(`${pkg}/`))
                return { id: target, external: true }
            }

            return null
          },
          load(id) {
            if (id === virtualId) return entrySource

            return null
          },
        },
      ],
    })

    const output = result.output[0]
    // Rolldown emits external CJS deps as `__require("pkg")` (unminified) or a
    // short helper call (minified), which throw in deno_core's V8 (no `require`).
    // Rewrite them into a static ESM import of the shared vendor module so the
    // whole runtime resolves to ONE React instance (file:///react_vendor/react.js).
    let code = output.code
    if (entry.externals) {
      code = rewriteExternalRequires(code, entry.externals)
      assertExternalsRewritten(entry.name, code, entry.externals)
    }

    if (code.includes('__webpack_chunk_load__'))
      code = code.replaceAll('__webpack_chunk_load__', '__rari_chunk_load__')

    if (code.includes('__webpack_require__')) {
      if (code.includes('__webpack_require__.u'))
        code = code.replaceAll('__webpack_require__.u', '({}).u')
      code = code.replaceAll('__webpack_require__', '__rari_rsc_require__')
    }

    writeVendorBundle(entry, code)
  } finally {
    if (tempPath != null && tempPath !== '') fs.rmSync(tempPath, { force: true })
  }
}

async function bundleEntry(entry: BundleEntry): Promise<void> {
  if (entry.source != null && entry.source !== '') {
    bundleShimEntry(entry)
    return
  }

  await bundleCjsEntry(entry)
}

async function main(): Promise<void> {
  console.log('Bundling React CJS → ESM for rari...')
  console.log(`  Output: ${path.relative(ROOT, OUT_DIR)}/`)
  console.log('')

  fs.mkdirSync(OUT_DIR, { recursive: true })

  for (const entry of entries) await bundleEntry(entry)

  const indexLines = [
    `/**`,
    ` * Re-exports for rari's React server vendor bundle.`,
    ` * Auto-generated. Do not edit manually.`,
    ` */`,
    `export { default as React } from './react.js'`,
    `export { renderToReadableStream } from './react-dom-server.js'`,
    `export { jsx, jsxs, Fragment } from './react-jsx-runtime.js'`,
    `export { createFromReadableStream } from './react-server-dom-webpack-client.js'`,
    `export * as ReactServerRenderer from './react-server-dom-webpack-server.js'`,
    '',
  ]
  fs.writeFileSync(path.join(OUT_DIR, 'index.js'), indexLines.join('\n'), 'utf-8')

  fs.writeFileSync(
    path.join(OUT_DIR, 'versions.json'),
    `${JSON.stringify(VENDORED_VERSIONS)}\n`,
    'utf-8',
  )
  console.log('  versions.json')

  console.log('')
  console.log('Done.')
}

main().catch((err: unknown) => {
  console.error('Bundle failed:', err)
  process.exit(1)
})
