// oxlint-disable typescript/prefer-readonly-parameter-types
declare class WebSocketStream {}

interface ServerManifestEntry {
  id: string
  name?: string
  chunks: readonly string[]
}

type ServerManifest = Readonly<Partial<Record<string, Readonly<ServerManifestEntry>>>>

interface GlobalThis {
  [K: string]: unknown
  'Deno': typeof Deno
  'RARI_STREAM_DEBUG'?: boolean
  'process'?: {
    env: Record<string, string | undefined>
    cwd: () => string
    version: string
    versions: Record<string, string>
    platform: string
    arch: string
    argv: string[]
    execPath: string
    execArgv: string[]
    pid: number
    ppid: number
    nextTick?: (callback: () => void) => void
    [key: string]: any
  }
  'Buffer'?: any
  'global'?: typeof globalThis
  'require'?: {
    (specifier: string): any
    resolve: (specifier: string) => string
  }
  '~rsc'?: {
    modules?: Record<string, { default?: unknown; [key: string]: unknown }>
  }
  '~suspense'?: {
    discoveredBoundaries?: unknown[]
    pendingPromises?: unknown[]
    promises?: Record<string, unknown>
    currentBoundaryId?: string | null
  }
  '~reactDomServer'?: {
    renderToPipeableStream: (
      element: unknown,
      options?: Readonly<{
        nonce?: string
        onShellReady?: () => void
        onAllReady?: () => void
        onShellError?: (error: unknown) => void
        onError?: (error: unknown) => void
      }>,
    ) => { pipe: (destination: unknown) => unknown; abort: (reason?: unknown) => void }
  }
  '~flightClient'?: {
    createFromReadableStream: (
      stream: ReadableStream,
      options?: Readonly<{ ssrManifest?: unknown }>,
    ) => Promise<unknown>
  }
  '~flightServer'?: {
    renderToPipeableStream: (
      element: unknown,
      bundlerConfig: unknown,
      options?: Readonly<{ onError?: (error: unknown) => void; temporaryReferences?: unknown }>,
    ) => { pipe: (destination: unknown) => unknown; abort: (reason?: unknown) => void }
    decodeAction?: (
      body: FormData,
      serverManifest: ServerManifest,
    ) => Promise<(() => Promise<unknown>) | null>
    decodeFormState?: (
      actionResult: unknown,
      body: FormData,
      serverManifest: ServerManifest,
    ) => Promise<unknown>
    decodeReply?: (body: string | FormData, serverManifest: ServerManifest) => Promise<unknown>
  }
  '~promises'?: {
    currentObject?: unknown
    resolvedValue?: unknown
    resolutionComplete?: boolean
  }
  'renderToFlight'?: (element: unknown) => Promise<string>
  'renderToFlightPayload'?: (element: unknown) => Promise<{ text: string; binary?: Uint8Array }>
  'React'?: {
    createElement: (component: unknown, props: unknown, ...children: readonly unknown[]) => unknown
    cloneElement: (element: unknown, props?: unknown, ...children: readonly unknown[]) => unknown
    Fragment: symbol
    Suspense: symbol
    use: <T>(usable: T | Promise<T>) => T
    cache: <T extends (...args: readonly any[]) => any>(fn: T) => T
  }
  '__RARI_DEV__'?: boolean
  '__rariInvalidateUseCache'?: (tag: string) => Promise<number>
  '__rariGetActiveUseCacheTags'?: () => string[]
  '~rari'?: {
    isDevelopment?: boolean
    clearHmrComponent?: (componentId: string) => { success: boolean; deleted: boolean }
    apiHandler?: {
      callHandler: (requestData: any, moduleSpecifier: string, methodName: string) => Promise<any>
    }
    ssrModules?: Partial<Record<string, { default?: unknown; [key: string]: unknown }>>
    serverManifest?: Partial<Record<string, ServerManifestEntry>>
    clientReferenceManifest?: Record<
      string,
      { id: string; chunks: readonly string[]; name: string }
    >
    actionPostUrl?: string
    actionRefreshSearch?: string
    isActionRefreshCompose?: boolean
    actionRefreshElement?: unknown
    actionFormState?: unknown
    capturedElement?: unknown
    capturedByStream?: Record<string, unknown>
    pendingActionResults?: Map<string, unknown>
    discardActionResult?: (requestId: string) => void
    runServerAction?: () => Promise<Record<string, unknown>>
    encodeActionFlight?: (
      binaryKey: string,
      requestId: string,
    ) => Promise<{ '~actionFlight': true }>
    metadataCollector?: {
      collect: (
        layoutPaths: readonly string[],
        pagePath: string,
        params: Readonly<Record<string, string>>,
        searchParams: Readonly<Record<string, string>>,
      ) => Promise<unknown[]>
      collectDetailed: (
        layoutPaths: readonly string[],
        pagePath: string,
        params: Readonly<Record<string, string>>,
        searchParams: Readonly<Record<string, string>>,
      ) => Promise<{
        metadata: unknown[]
        cacheable: boolean
        dynamic: boolean
        cacheTags: string[]
        pageLife: { maxAge?: number; stale: number } | undefined
      }>
    }
    injectMetadataIntoDocument?: (element: unknown, metadata: unknown) => unknown
    buildMetadataHeadElements?: (metadata: unknown) => unknown[]
    hoistBlockingHeadScripts?: (element: unknown) => {
      readonly element: unknown
      readonly html: string
    }
    blockingHeadScriptsHtml?: string
    blockingHeadByStream?: Record<string, string>
    componentLoader?: {
      registerComponent: (moduleSpecifier: string, componentId: string) => Promise<unknown>
      registerServerAction: (moduleSpecifier: string, actionId: string) => Promise<unknown>
      markClientComponent: (componentId: string) => void
      stageHmrComponent: (moduleSpecifier: string, componentId: string) => Promise<unknown>
      commitHmrComponent: (componentId: string) => unknown
      discardHmrComponent: (componentId: string) => unknown
    }
    cookies?: () => unknown
    headers?: () => unknown
    pageCacheTags?: Set<string>
    pageCacheLife?: { stale?: number; revalidate?: number; expire?: number }
    pageExpiresAt?: number
    readsRequestData?: boolean
    pageLife?: () => { maxAge?: number; stale: number } | undefined
    useCacheBuildId?: string
    useCacheDynamicDepth?: number
    markUseCacheDynamic?: () => void
    invalidateUseCache?: (input: Readonly<{ tag?: string; path?: string }>) => Promise<void>
    requestStorage?: {
      run: <T>(
        store: Readonly<{
          requestId: string
          streamId?: string
          capturedElement?: unknown
          state?: Record<string, unknown>
        }>,
        fn: () => T,
      ) => T
      getStore: () =>
        | {
            requestId?: string
            streamId?: string
            capturedElement?: unknown
            state?: Record<string, unknown>
          }
        | undefined
    }
    currentRequestId?: () => string
    runInRequest?: (requestId: string, run: () => unknown) => unknown
    startRenderCache?: () => void
    runWithRenderCache?: (requestId: string, run: () => unknown) => unknown
    renderCache?: () => Map<unknown, unknown> | undefined
    renderStreamingDocument?: (
      options: Readonly<{
        readonly capturedElement: unknown
        readonly headContent: string
        readonly caughtErrors: unknown[]
        readonly streamId: string
        readonly pathname?: string
      }>,
    ) => Promise<void>
    renderStaticDocument?: (
      options: Readonly<{
        readonly capturedElement: unknown
        readonly headContent: string
        readonly caughtErrors: unknown[]
        readonly streamId?: string | null
        readonly onStream?: () => void
        readonly pathname?: string
      }>,
    ) => Promise<Uint8Array | null>
    startCacheHandlers?: (
      host: number,
      modules: Readonly<Record<string, string>>,
    ) => Promise<{ ready: boolean; error?: string }>
    composeRoute?: (
      options: Readonly<{
        readonly pageElement: unknown
        readonly layouts?: readonly {
          readonly componentId: string
          readonly isRoot: boolean
          readonly filePath: string
          readonly path: string
        }[]
        readonly templates?: readonly {
          readonly componentId: string
          readonly filePath: string
          readonly ssrModuleKey: string
        }[]
        readonly pathname: string
        readonly templateKey: string
        readonly errorComponentId?: string
        readonly metadata?: unknown
        readonly deferFlight?: boolean
        readonly captureStreamId?: string | null
        readonly expandRootLayout?: boolean
        readonly reuseLayoutPaths?: readonly string[]
        readonly actionPostUrl?: unknown
        readonly timings: Record<string, number>
        readonly startTotal: number
      }>,
    ) => Promise<unknown>
    createPageElement?: (
      options: Readonly<{
        readonly pageComponentId: string
        readonly pageProps?: unknown
        readonly pageKey?: string
        readonly loadingComponentId?: string | null
        readonly useSuspense?: boolean
        readonly routeFilePath?: string
        readonly loadingFilePath?: string
        readonly notFoundComponentId?: string | null
        readonly notFoundFilePath?: string
      }>,
    ) => unknown
    wrapLayoutReuse?: (path: string, child: unknown, expandDocument: boolean) => unknown
    stampLayoutPath?: (path: string, child: unknown) => unknown
    requireCreateElement?: () => (
      component: unknown,
      props: unknown,
      ...children: readonly unknown[]
    ) => unknown
    injectStreamError?: (caughtErrors: unknown[], streamId: string) => Promise<void>
    pumpFlightStream?: (
      element: unknown,
      pumpChunk: (text: string) => Promise<boolean>,
    ) => Promise<void>
  }
}

declare const g: GlobalThis
