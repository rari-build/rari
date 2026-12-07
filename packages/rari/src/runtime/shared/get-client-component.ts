// oxlint-disable typescript/prefer-readonly-parameter-types
import type { ComponentInfo } from './types'
import { createElement } from 'react'
import { toPosixPath } from '@/shared/utils/path'
import { isComponentType, isFunction, isRecord, toError } from '@/shared/utils/type-guards'
import { getClientComponents } from './rari-global'
import './types'

type LazyComponentInfo = ComponentInfo

interface ComponentLookup {
  info: LazyComponentInfo
  exportName?: string
}

function resolveExportName(
  componentInfo: LazyComponentInfo,
  exportNameFromId?: string,
): string | undefined {
  if (exportNameFromId !== undefined) return exportNameFromId

  const registryExportName = componentInfo.exportName
  if (registryExportName != null && registryExportName !== '') return registryExportName

  return undefined
}

// oxlint-disable-next-line typescript/promise-function-async
function executeLoader(componentInfo: LazyComponentInfo): Promise<unknown> {
  componentInfo.loading = true
  componentInfo.loadPromise = componentInfo.loader!()
    .then((module: unknown) => {
      componentInfo.component = module
      componentInfo.registered = true
      componentInfo.loading = false
      return module
    })
    .catch((error: unknown) => {
      console.error(`[rari] Failed to load component ${componentInfo.id}:`, error)
      componentInfo.loading = false
      componentInfo.loadError = error
      componentInfo.loadPromise = undefined
      throw error
    })
  return componentInfo.loadPromise
}

async function ensureComponentLoaded(
  componentInfo: LazyComponentInfo,
  exportName?: string,
): Promise<any> {
  if (componentInfo.component != null) return getComponentFromInfo(componentInfo, exportName)

  if (componentInfo.loadPromise) {
    await componentInfo.loadPromise
    return getComponentFromInfo(componentInfo, exportName)
  }

  if (componentInfo.loader) {
    const loadedModule = await executeLoader(componentInfo)
    if (loadedModule == null) return null

    return getComponentFromInfo(componentInfo, exportName)
  }

  return null
}

function getComponentFromInfo(componentInfo: LazyComponentInfo, exportName?: string): unknown {
  const raw: unknown = componentInfo.component
  if (raw == null) return null

  if (isFunction(raw)) return raw

  if (!isRecord(raw)) return null

  if (exportName == null || exportName === '' || exportName === 'default') return raw.default ?? raw

  if (exportName in raw) return raw[exportName]

  const defaultExport = raw.default
  if (isRecord(defaultExport) && exportName in defaultExport) return defaultExport[exportName]

  return null
}

function findComponentInfo(id: string): ComponentLookup | null {
  const clientComponents = getClientComponents()

  if (id in clientComponents) {
    const hashIndex = id.lastIndexOf('#')
    const exportName = hashIndex === -1 ? undefined : id.slice(hashIndex + 1)
    return {
      info: clientComponents[id],
      exportName: resolveExportName(clientComponents[id], exportName),
    }
  }

  const hashIndex = id.lastIndexOf('#')
  if (hashIndex === -1) return null
  const baseId = id.slice(0, hashIndex)
  if (!(baseId in clientComponents)) return null
  return {
    info: clientComponents[baseId],
    exportName: id.slice(hashIndex + 1),
  }
}

function startComponentLoad(componentInfo: LazyComponentInfo): Promise<any> | undefined {
  if (componentInfo.component != null || componentInfo.loader == null)
    return componentInfo.loadPromise

  if (componentInfo.loadError != null) return Promise.reject(toError(componentInfo.loadError))

  if (!componentInfo.loadPromise) return executeLoader(componentInfo)

  return componentInfo.loadPromise
}

function formatLoadedModule(
  componentInfo: LazyComponentInfo,
  mod: unknown,
  exportName?: string,
): any {
  const resolvedExport = resolveExportName(componentInfo, exportName)
  const component = getComponentFromInfo({ ...componentInfo, component: mod }, resolvedExport)

  if (component == null) {
    if (isRecord(mod) && ('default' in mod || '__esModule' in mod)) return mod

    if (isFunction(mod)) {
      const name = resolvedExport != null && resolvedExport !== '' ? resolvedExport : 'default'
      return { default: mod, [name]: mod, __esModule: true }
    }

    return mod
  }

  const name = resolvedExport != null && resolvedExport !== '' ? resolvedExport : 'default'
  const moduleRecord = isRecord(mod) ? mod : {}
  return {
    ...moduleRecord,
    default: component,
    [name]: component,
    __esModule: true,
  }
}

const suspenseModules = new WeakMap<LazyComponentInfo, Map<string, unknown>>()

function cachedSuspenseModule(componentInfo: LazyComponentInfo, exportName?: string): unknown {
  return suspenseModules.get(componentInfo)?.get(suspenseExportKey(componentInfo, exportName))
}

function suspenseExportKey(componentInfo: LazyComponentInfo, exportName?: string): string {
  const resolvedExport = resolveExportName(componentInfo, exportName)
  return resolvedExport != null && resolvedExport !== '' ? resolvedExport : 'default'
}

function createSuspenseModule(
  componentInfo: LazyComponentInfo,
  id: string,
  loadPromise: Promise<any>,
  exportName?: string,
): any {
  const resolvedExport = resolveExportName(componentInfo, exportName)
  const exportKey = suspenseExportKey(componentInfo, exportName)

  const SuspendingComponent = (props: any) => {
    if (componentInfo.loadError != null) throw toError(componentInfo.loadError)

    if (componentInfo.component != null) {
      const Component = getComponentFromInfo(componentInfo, resolvedExport)
      if (Component == null)
        throw new Error(`[rari] Lazy component "${id}" loaded but export "${exportKey}" is missing`)

      if (!isComponentType(Component))
        throw new Error(`[rari] Lazy component "${id}" export "${exportKey}" is not a component`)

      return createElement(Component, props)
    }
    // oxlint-disable-next-line typescript/only-throw-error
    throw startComponentLoad(componentInfo) ?? loadPromise
  }
  SuspendingComponent.displayName = `Lazy(${componentInfo.displayName ?? componentInfo.exportName ?? id})`

  const suspenseModule = {
    default: SuspendingComponent,
    [exportKey]: SuspendingComponent,
    __esModule: true,
  }
  let byExport = suspenseModules.get(componentInfo)
  if (byExport == null) {
    byExport = new Map()
    suspenseModules.set(componentInfo, byExport)
  }
  byExport.set(exportKey, suspenseModule)
  return suspenseModule
}

export function requireClientComponent(id: string): any {
  const lookup = findComponentInfo(id)
  if (!lookup) {
    if (import.meta.env.DEV)
      console.warn(`[rari] __rari_require__: component "${id}" not found in registry`)

    return {}
  }

  const { info: componentInfo, exportName } = lookup

  const suspenseModule = cachedSuspenseModule(componentInfo, exportName)
  if (suspenseModule != null) return suspenseModule

  if (componentInfo.component != null)
    return formatLoadedModule(componentInfo, componentInfo.component, exportName)

  if (componentInfo.loader) {
    if (componentInfo.loadError != null)
      return createSuspenseModule(componentInfo, id, Promise.resolve(), exportName)

    const loadPromise = startComponentLoad(componentInfo)
    if (loadPromise) return createSuspenseModule(componentInfo, id, loadPromise, exportName)
  }

  return {}
}

export async function getClientComponent(id: string): Promise<any> {
  const lookup = findComponentInfo(id)
  if (!lookup) return null

  return ensureComponentLoaded(lookup.info, lookup.exportName)
}

export function installRscChunkLoader(): void {
  if (typeof window === 'undefined') return

  const resolveChunkComponent = (chunkId: string) => {
    const clientComponents = getClientComponents()
    const normalized = toPosixPath(chunkId)
    if (chunkId in clientComponents) return clientComponents[chunkId]
    if (normalized in clientComponents) return clientComponents[normalized]
    return Object.values(clientComponents).find(
      info => info.path === chunkId || info.path === normalized,
    )
  }

  Reflect.set(globalThis, '__rari_get_script_filename__', (chunkId: string) => {
    const raw = resolveChunkComponent(chunkId)?.path ?? toPosixPath(chunkId)
    const filePath = toPosixPath(raw)
    if (filePath.startsWith('http://') || filePath.startsWith('https://')) return filePath

    const srcIndex = filePath.indexOf('/src/')
    if (srcIndex !== -1) return filePath.slice(srcIndex)
    if (filePath.startsWith('src/')) return `/${filePath}`
    if (filePath.startsWith('/')) return filePath
    return `/${filePath}`
  })

  Reflect.set(globalThis, '__rari_chunk_load__', async (chunkId: string) => {
    const componentInfo = resolveChunkComponent(chunkId)

    if (componentInfo && componentInfo.component == null && componentInfo.loader != null) {
      const loadPromise = startComponentLoad(componentInfo)
      if (loadPromise) return loadPromise.then(() => undefined)
    }

    if (componentInfo?.loadPromise != null) return componentInfo.loadPromise.then(() => undefined)

    return Promise.resolve()
  })
}
