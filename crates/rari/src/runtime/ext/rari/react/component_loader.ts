interface RegistrationResult {
  success: boolean
  error?: string
  hasDefault?: boolean
  exportCount?: number
}

interface ModuleNamespace {
  default?: unknown
  [key: string]: unknown
}

const pendingHmrModules = new Map<string, ModuleNamespace>()

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function rscModules(): Partial<Record<string, ModuleNamespace>> {
  const rsc = (g['~rsc'] ??= {})
  return (rsc.modules ??= {})
}

async function registerComponent(
  moduleSpecifier: string,
  componentId: string,
): Promise<RegistrationResult> {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const moduleNamespace: ModuleNamespace = await import(moduleSpecifier)
    rscModules()[componentId] = moduleNamespace

    return {
      success: true,
      hasDefault: moduleNamespace.default != null,
      exportCount: Object.keys(moduleNamespace).length,
    }
  } catch (error) {
    console.error(`Failed to register component ${componentId}:`, error)
    return { success: false, error: errorMessage(error) }
  }
}

async function registerServerAction(
  moduleSpecifier: string,
  actionId: string,
): Promise<RegistrationResult> {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const moduleNamespace: ModuleNamespace = await import(moduleSpecifier)
    const rari = (g['~rari'] ??= {})
    const serverManifest = (rari.serverManifest ??= {})
    const ssrModules = (rari.ssrModules ??= {})

    serverManifest[actionId] = { id: actionId, chunks: [] }
    ssrModules[actionId] = moduleNamespace
    for (const [name, value] of Object.entries(moduleNamespace)) {
      if (typeof value !== 'function') continue
      const fullId = `${actionId}#${name}`
      serverManifest[fullId] = { id: actionId, name, chunks: [] }
      ssrModules[fullId] = moduleNamespace
    }

    return { success: true }
  } catch (error) {
    console.error(`Failed to register server action ${actionId}:`, error)
    return { success: false, error: errorMessage(error) }
  }
}

function markClientComponent(componentId: string): void {
  const moduleNamespace = rscModules()[componentId]
  if (moduleNamespace == null) return
  const component =
    moduleNamespace.default ?? Object.values(moduleNamespace).find(v => typeof v === 'function')
  if (typeof component !== 'function') return
  Object.assign(component, { '~isClientComponent': true, '~clientComponentId': componentId })
}

async function stageHmrComponent(
  moduleSpecifier: string,
  componentId: string,
): Promise<RegistrationResult> {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const moduleNamespace: ModuleNamespace = await import(moduleSpecifier)
    pendingHmrModules.set(componentId, moduleNamespace)
    return { success: true, hasDefault: moduleNamespace.default != null }
  } catch (error) {
    console.error(`[rari] Failed to stage pending component ${componentId}:`, error)
    return { success: false, error: errorMessage(error) }
  }
}

function commitHmrComponent(componentId: string): RegistrationResult {
  const moduleNamespace = pendingHmrModules.get(componentId)
  if (moduleNamespace == null)
    return { success: false, error: `No pending HMR payload for ${componentId}` }
  rscModules()[componentId] = moduleNamespace
  pendingHmrModules.delete(componentId)
  return { success: true }
}

function discardHmrComponent(componentId: string): RegistrationResult {
  pendingHmrModules.delete(componentId)
  return { success: true }
}

;(g['~rari'] ??= {}).componentLoader = {
  registerComponent,
  registerServerAction,
  markClientComponent,
  stageHmrComponent,
  commitHmrComponent,
  discardHmrComponent,
}
