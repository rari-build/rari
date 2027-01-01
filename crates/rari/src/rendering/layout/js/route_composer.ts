// oxlint-disable typescript/prefer-readonly-parameter-types
;(function initRouteComposer() {
  if (
    typeof g['~rari']?.composeRoute === 'function' &&
    typeof g['~rari']?.createPageElement === 'function'
  ) {
    return
  }

  type WrapLayoutReuseFn = NonNullable<NonNullable<(typeof g)['~rari']>['wrapLayoutReuse']>
  type StampLayoutPathFn = NonNullable<NonNullable<(typeof g)['~rari']>['stampLayoutPath']>
  type RequireCreateElementFn = NonNullable<
    NonNullable<(typeof g)['~rari']>['requireCreateElement']
  >

  function requireWrapLayoutReuse(): WrapLayoutReuseFn {
    const wrap = g['~rari']?.wrapLayoutReuse
    if (typeof wrap !== 'function') {
      throw new TypeError('[rari] wrapLayoutReuse not loaded')
    }
    return wrap
  }

  function requireStampLayoutPath(): StampLayoutPathFn {
    const stamp = g['~rari']?.stampLayoutPath
    if (typeof stamp !== 'function') {
      throw new TypeError('[rari] stampLayoutPath not loaded')
    }
    return stamp
  }

  function requireCreateElement(): ReturnType<RequireCreateElementFn> {
    const require_ = g['~rari']?.requireCreateElement
    if (typeof require_ !== 'function') {
      throw new TypeError('[rari] requireCreateElement not loaded')
    }
    return require_()
  }

  interface LayoutSpec {
    readonly componentId: string
    readonly isRoot: boolean
    readonly filePath: string
    readonly path: string
  }

  interface TemplateSpec {
    readonly componentId: string
    readonly filePath: string
    readonly ssrModuleKey: string
  }

  interface ComposeRouteOptions {
    readonly pageElement: unknown
    readonly layouts?: readonly LayoutSpec[]
    readonly templates?: readonly TemplateSpec[]
    readonly pathname: string
    readonly templateKey: string
    readonly errorComponentId?: string
    readonly metadata?: unknown
    readonly deferFlight?: boolean
    readonly captureStreamId?: string | null
    readonly expandRootLayout?: boolean
    readonly reuseLayoutPaths?: readonly string[]
    readonly actionPostUrl?: unknown
    readonly flightBinaryKey?: string | null
    readonly timings: Record<string, number>
    readonly startTotal: number
  }

  function isThenable(value: unknown): value is PromiseLike<unknown> {
    if (value == null || (typeof value !== 'object' && typeof value !== 'function')) return false
    return typeof Reflect.get(value, 'then') === 'function'
  }

  function resolveTemplateExport(moduleNamespace: unknown): unknown {
    if (moduleNamespace == null || typeof moduleNamespace !== 'object') return null
    const defaultExport: unknown = Reflect.get(moduleNamespace, 'default')
    if (typeof defaultExport === 'function') return defaultExport
    for (const value of Object.values(moduleNamespace)) {
      if (typeof value === 'function') return value
    }
    return null
  }

  function resolveRegisteredComponent(componentId: string): unknown {
    return resolveTemplateExport(g['~rsc']?.modules?.[componentId])
  }

  function clientReference(id: string): object {
    return { $$typeof: Symbol.for('react.client.reference'), $$id: id, $$async: false }
  }

  function resolveClientReference(
    filePath: string | undefined,
    exportName = 'default',
  ): object | null {
    const id = `${filePath ?? ''}#${exportName}`
    return g['~rari']?.clientReferenceManifest?.[id] == null ? null : clientReference(id)
  }

  function resolveRouteComponent(id: string, filePath: string | undefined): unknown {
    const fromClient = resolveClientReference(filePath)
    if (fromClient != null) return fromClient

    const registered = resolveRegisteredComponent(id)
    return typeof registered === 'function' ? registered : null
  }

  function resolveTemplateComponent(componentId: string, ssrModuleKey: string): unknown {
    const fromClient = resolveClientReference(ssrModuleKey)
    if (fromClient != null) return fromClient

    const fromRsc = resolveRegisteredComponent(componentId)
    if (typeof fromRsc === 'function') return fromRsc

    const ssrModules = g['~rari']?.ssrModules
    const fromSsr =
      resolveTemplateExport(ssrModules?.[componentId]) ??
      resolveTemplateExport(ssrModules?.[ssrModuleKey]) ??
      resolveTemplateExport(ssrModules?.[`${ssrModuleKey}#default`])
    if (typeof fromSsr === 'function') return fromSsr

    throw new TypeError(`Template component ${componentId} not found`)
  }

  async function wrapLayout(
    layout: LayoutSpec,
    child: unknown,
    pathname: string,
    expandDocument: boolean,
    reuse: boolean,
    timings: Record<string, number>,
    index: number,
  ): Promise<unknown> {
    const start = performance.now()
    let result: unknown

    if (reuse) {
      result = requireWrapLayoutReuse()(layout.path, child, expandDocument)
    } else {
      const LayoutComponent = resolveRouteComponent(layout.componentId, layout.filePath)
      if (LayoutComponent == null) {
        throw new TypeError(`Layout component ${layout.componentId} not found`)
      }

      const stampedChild = requireStampLayoutPath()(layout.path, child)
      const layoutProps = { children: stampedChild, pathname }
      if (expandDocument) {
        if (typeof LayoutComponent !== 'function') {
          throw new TypeError(
            `Root layout ${layout.filePath} cannot be a client component. Remove 'use client' and move the interactive parts into a child component.`,
          )
        }
        const invoked: unknown = Reflect.apply(LayoutComponent, undefined, [layoutProps])
        result = isThenable(invoked) ? await invoked : invoked
      } else {
        result = requireCreateElement()(LayoutComponent, layoutProps)
      }
    }

    timings[`layout${index}`] = performance.now() - start
    return result
  }

  function wrapTemplate(
    template: TemplateSpec,
    child: unknown,
    templateKey: string,
    timings: Record<string, number>,
    index: number,
  ): unknown {
    const start = performance.now()
    const TemplateComponent = resolveTemplateComponent(template.componentId, template.ssrModuleKey)
    const result = requireCreateElement()(TemplateComponent, { key: templateKey }, child)
    timings[`template${index}`] = performance.now() - start
    return result
  }

  function wrapErrorBoundary(child: unknown, errorComponentId: string): unknown {
    const ErrorWrapper = clientReference('virtual:error-boundary-wrapper.tsx#ErrorBoundaryWrapper')
    return requireCreateElement()(ErrorWrapper, { errorComponentId }, child)
  }

  async function finalizeComposition(
    element: unknown,
    options: ComposeRouteOptions,
    timings: Record<string, number>,
    startTotal: number,
  ): Promise<unknown> {
    const startFlight = performance.now()
    const prepared = await prepareElementForFlight(element, options)
    if (prepared.deferred) return undefined

    const renderToFlightPayload = g.renderToFlightPayload
    if (typeof renderToFlightPayload !== 'function') {
      throw new TypeError('[rari] renderToFlightPayload is not available')
    }
    const payload = await renderToFlightPayload(prepared.element)

    timings.flightRender = performance.now() - startFlight
    timings.total = performance.now() - startTotal

    return storeRenderResult(payload.text, options, timings, payload.binary)
  }

  async function prepareElementForFlight(
    element: unknown,
    options: ComposeRouteOptions,
  ): Promise<{ element: unknown; deferred: boolean }> {
    let elementToRender = element
    const metadata = options.metadata
    const rari = (g['~rari'] ??= {})
    const hasMetadata =
      metadata != null && typeof metadata === 'object' && Object.keys(metadata).length > 0

    if (hasMetadata && typeof rari.injectMetadataIntoDocument === 'function') {
      const injected = rari.injectMetadataIntoDocument(elementToRender, metadata)
      elementToRender = isThenable(injected) ? await injected : injected
    }

    let blockingHeadHtml = ''
    if (typeof rari.hoistBlockingHeadScripts === 'function') {
      const hoisted = rari.hoistBlockingHeadScripts(elementToRender)
      elementToRender = hoisted.element
      blockingHeadHtml = typeof hoisted.html === 'string' ? hoisted.html : ''
    }

    if (options.deferFlight === true) {
      captureDeferredElement(rari, options, elementToRender, blockingHeadHtml)
      return { element: elementToRender, deferred: true }
    }

    return { element: elementToRender, deferred: false }
  }

  function captureDeferredElement(
    rari: Record<string, unknown>,
    options: ComposeRouteOptions,
    elementToRender: unknown,
    blockingHeadHtml: string,
  ): void {
    const streamId = options.captureStreamId
    if (streamId != null && streamId !== '') {
      if (rari.capturedByStream == null || typeof rari.capturedByStream !== 'object') {
        rari.capturedByStream = Object.create(null)
      }
      if (rari.blockingHeadByStream == null || typeof rari.blockingHeadByStream !== 'object') {
        rari.blockingHeadByStream = Object.create(null)
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      ;(rari.capturedByStream as Record<string, unknown>)[streamId] = elementToRender
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      ;(rari.blockingHeadByStream as Record<string, unknown>)[streamId] = blockingHeadHtml
      return
    }
    if (rari.isActionRefreshCompose === true) {
      rari.actionRefreshElement = elementToRender
    } else {
      rari.capturedElement = elementToRender
    }
    rari.blockingHeadScriptsHtml = blockingHeadHtml
  }

  function storeRenderResult(
    flightText: unknown,
    options: ComposeRouteOptions,
    timings: Record<string, number>,
    flightBinary?: Uint8Array,
  ): unknown {
    const suspense = g['~suspense']
    const boundaries = suspense?.discoveredBoundaries ?? []
    const pendingPromises = suspense?.pendingPromises ?? []

    const binaryKey = options.flightBinaryKey
    const sentBinary = flightBinary != null && binaryKey != null && binaryKey !== ''
    if (sentBinary) Deno.core.ops.op_rari_put_binary(binaryKey, flightBinary)

    const rari = g['~rari']
    const isDynamic = (rari?.useCacheDynamicDepth ?? 0) > 0
    const pageCacheTags = isDynamic
      ? []
      : [...new Set([...(rari?.pageCacheTags ?? []), ...(g.__rariGetActiveUseCacheTags?.() ?? [])])]

    const result = {
      flight_text: sentBinary ? '' : flightText,
      flight_binary: sentBinary ? true : undefined,
      is_dynamic: isDynamic,
      page_cache_tags: pageCacheTags,
      page_life: rari?.pageLife?.(),
      boundaries,
      pending_promises: pendingPromises,
      has_suspense: boundaries.length > 0 || pendingPromises.length > 0,
      timings,
      metadata: options.metadata ?? {},
      success: true,
    }

    return toJsonForRust(result)
  }

  function toJsonForRust(value: unknown): unknown {
    try {
      const serialized = JSON.stringify(value)
      const json: unknown = JSON.parse(serialized)
      return json
    } catch {
      return value
    }
  }

  async function composeRoute(options: ComposeRouteOptions): Promise<unknown> {
    const rari = (g['~rari'] ??= {})
    if (options.actionPostUrl !== undefined) {
      rari.actionPostUrl =
        typeof options.actionPostUrl === 'string' ? options.actionPostUrl : undefined
    }

    resetSuspenseState()
    rari.startRenderCache?.()

    const timings = options.timings
    const startTotal = options.startTotal
    const reusePaths = new Set(options.reuseLayoutPaths ?? [])
    const layouts = options.layouts ?? []
    const templates = options.templates ?? []
    const pathname = options.pathname
    const templateKey = options.templateKey
    const expandRootLayout = options.expandRootLayout !== false

    let current: unknown = options.pageElement
    current = wrapAllTemplates(templates, current, templateKey, timings)
    current = await wrapNestedAndRootLayouts(
      layouts,
      current,
      pathname,
      expandRootLayout,
      reusePaths,
      timings,
      options.errorComponentId ?? '',
    )

    return finalizeComposition(current, options, timings, startTotal)
  }

  function resetSuspenseState(): void {
    const suspense = (g['~suspense'] ??= {})
    suspense.discoveredBoundaries = []
    suspense.pendingPromises = []
    suspense.promises = {}
    suspense.currentBoundaryId = null
  }

  function wrapAllTemplates(
    templates: readonly TemplateSpec[],
    pageElement: unknown,
    templateKey: string,
    timings: Record<string, number>,
  ): unknown {
    let current = pageElement
    for (let i = templates.length - 1, wrapIndex = 0; i >= 0; i -= 1, wrapIndex += 1) {
      const template = templates[i] as TemplateSpec | undefined
      if (template == null) continue
      current = wrapTemplate(template, current, templateKey, timings, wrapIndex)
    }
    return current
  }

  async function wrapNestedAndRootLayouts(
    layouts: readonly LayoutSpec[],
    pageElement: unknown,
    pathname: string,
    expandRootLayout: boolean,
    reusePaths: ReadonlySet<string>,
    timings: Record<string, number>,
    errorComponentId: string,
  ): Promise<unknown> {
    const nestedLayouts: LayoutSpec[] = []
    const rootLayouts: LayoutSpec[] = []
    for (const layout of layouts) {
      if (layout.isRoot) rootLayouts.push(layout)
      else nestedLayouts.push(layout)
    }

    let current = pageElement
    let layoutIndex = 0
    for (let i = nestedLayouts.length - 1; i >= 0; i -= 1) {
      const layout = nestedLayouts[i] as LayoutSpec | undefined
      if (layout == null) continue
      current = await wrapLayout(
        layout,
        current,
        pathname,
        false,
        reusePaths.has(layout.path),
        timings,
        layoutIndex,
      )
      layoutIndex += 1
    }

    current = wrapErrorBoundary(current, errorComponentId)

    for (let i = rootLayouts.length - 1; i >= 0; i -= 1) {
      const layout = rootLayouts[i] as LayoutSpec | undefined
      if (layout == null) continue
      current = await wrapLayout(
        layout,
        current,
        pathname,
        expandRootLayout,
        reusePaths.has(layout.path),
        timings,
        layoutIndex,
      )
      layoutIndex += 1
    }

    return current
  }

  const rari = (g['~rari'] ??= {})
  rari.composeRoute = composeRoute

  type CreatePageElementFn = NonNullable<NonNullable<(typeof g)['~rari']>['createPageElement']>
  type CreatePageElementOptions = Parameters<CreatePageElementFn>[0]

  function requireNamedComponent(
    id: string,
    label: 'Page' | 'Loading',
    filePath: string | undefined,
  ): unknown {
    const Component = resolveRouteComponent(id, filePath)
    if (Component != null) return Component
    const hint = filePath != null && filePath !== '' ? ` in route ${filePath}` : ''
    throw new TypeError(`${label} component ${id} not found${hint}`)
  }

  function keyedPageProps(options: CreatePageElementOptions): object {
    const pageKey =
      typeof options.pageKey === 'string' && options.pageKey !== '' ? options.pageKey : undefined
    const baseProps =
      options.pageProps != null && typeof options.pageProps === 'object' ? options.pageProps : {}
    return pageKey != null ? Object.assign({}, baseProps, { key: pageKey }) : baseProps
  }

  function wrapNotFoundBoundary(page: unknown, options: CreatePageElementOptions): unknown {
    const notFoundId = options.notFoundComponentId
    if (notFoundId == null || notFoundId === '') return page

    const NotFoundComponent = resolveRouteComponent(notFoundId, options.notFoundFilePath)
    const NotFoundBoundary = resolveClientReference(
      'virtual:error-boundary-wrapper.tsx',
      'NotFoundBoundary',
    )
    if (NotFoundComponent == null || NotFoundBoundary == null) return page

    const createElement = requireCreateElement()
    return createElement(
      NotFoundBoundary,
      { key: options.pageKey, notFound: createElement(NotFoundComponent, {}) },
      page,
    )
  }

  function createPageElement(options: CreatePageElementOptions): unknown {
    const createElement = requireCreateElement()
    const PageComponent = requireNamedComponent(
      options.pageComponentId,
      'Page',
      options.routeFilePath,
    )
    const pageElement = wrapNotFoundBoundary(
      createElement(PageComponent, keyedPageProps(options)),
      options,
    )
    const loadingId = options.loadingComponentId
    if (loadingId == null || loadingId === '') {
      return pageElement
    }

    const LoadingComponent = requireNamedComponent(loadingId, 'Loading', options.loadingFilePath)
    if (options.useSuspense !== true) {
      return pageElement
    }

    const react = g.React
    const Suspense = react != null ? Reflect.get(react, 'Suspense') : undefined
    if (Suspense == null) {
      throw new TypeError('[rari] Suspense is not available')
    }
    return createElement(Suspense, { fallback: createElement(LoadingComponent, {}) }, pageElement)
  }

  rari.createPageElement = createPageElement
})()
