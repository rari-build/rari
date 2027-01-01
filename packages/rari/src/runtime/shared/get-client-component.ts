// oxlint-disable typescript/prefer-readonly-parameter-types
import type { ComponentInfo } from './types'
import { TSX_EXT_REGEX } from '@/shared/regex-constants'
import { toPosixPath } from '@/shared/utils/path'
import { isFunction, isRecord } from '@/shared/utils/type-guards'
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
      componentInfo.loadPromise = undefined
      throw error
    })
  return componentInfo.loadPromise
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

export function requireClientComponent(id: string): any {
  const lookup = findComponentInfo(id)
  if (!lookup) {
    if (import.meta.env.DEV)
      console.warn(`[rari] __rari_require__: component "${id}" not found in registry`)

    return {}
  }

  const { info: componentInfo, exportName } = lookup

  if (componentInfo.component == null) return {}

  return formatLoadedModule(componentInfo, componentInfo.component, exportName)
}

const WINDOWS_DRIVE_REGEX = /^[a-z]:\//i

function devServerPath(componentPath: string): string {
  if (componentPath.startsWith('/')) return `/@fs${componentPath}`
  return WINDOWS_DRIVE_REGEX.test(componentPath) ? `/@fs/${componentPath}` : `/${componentPath}`
}

export async function importFromDevServer(path: string, timestamp?: number): Promise<unknown> {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '')
  const query = timestamp == null ? '' : `?t=${timestamp}`
  return import(/* @vite-ignore */ `${base}${path}${query}`) as Promise<unknown>
}

function registerNewClientComponent(path: string): void {
  if (!TSX_EXT_REGEX.test(path) || path.startsWith('virtual:')) return
  getClientComponents()[path] = {
    id: path.replace(TSX_EXT_REGEX, ''),
    path,
    type: 'client',
    registered: false,
    component: null,
    loader: async () => importFromDevServer(devServerPath(path)),
  }
}

export async function replaceUpdatedClientComponent(
  url: string,
  loadUpdated: () => Promise<unknown>,
): Promise<void> {
  const loaded = new Set(
    Object.values(getClientComponents()).filter(
      info => info.component != null && (info.url ?? devServerPath(info.path)) === url,
    ),
  )
  if (loaded.size === 0) return

  const module = await loadUpdated()
  for (const info of loaded) info.component = module
}

export async function clientComponentsSettled(): Promise<void> {
  const pending = Object.values(getClientComponents())
    .filter(info => info.loading === true)
    .map(async info => {
      await info.loadPromise
    })
  await Promise.allSettled(pending)
}

export function installRscChunkLoader(): void {
  if (typeof window === 'undefined') return

  Reflect.set(globalThis, '__rari_get_script_filename__', (chunkId: string) => {
    const clientComponents = getClientComponents()
    const filePath = toPosixPath(
      chunkId in clientComponents ? clientComponents[chunkId].path : chunkId,
    )
    if (filePath.startsWith('http://') || filePath.startsWith('https://')) return filePath

    const srcIndex = filePath.indexOf('/src/')
    if (srcIndex !== -1) return filePath.slice(srcIndex)
    if (filePath.startsWith('src/')) return `/${filePath}`
    if (filePath.startsWith('/')) return filePath
    return `/${filePath}`
  })

  Reflect.set(globalThis, '__rari_chunk_load__', async (chunkId: string) => {
    const clientComponents = getClientComponents()
    if (import.meta.env.DEV && !(chunkId in clientComponents)) registerNewClientComponent(chunkId)
    if (!(chunkId in clientComponents)) return

    const componentInfo = clientComponents[chunkId]
    if (componentInfo.loader == null || componentInfo.component != null) return

    await (componentInfo.loadPromise ?? executeLoader(componentInfo))
  })
}
