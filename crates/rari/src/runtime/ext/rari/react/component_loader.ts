interface ComponentRegistrationResult {
  success: boolean
  error?: string
  hasDefault?: boolean
  exportCount?: number
}

interface ModuleNamespace {
  default?: unknown
  [key: string]: unknown
}

async function registerComponent(
  moduleSpecifier: string,
  componentId: string,
): Promise<ComponentRegistrationResult> {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const moduleNamespace: ModuleNamespace = await import(moduleSpecifier)
    const rsc = (g['~rsc'] ??= {})
    rsc.modules ??= {}
    rsc.modules[componentId] = moduleNamespace

    return {
      success: true,
      hasDefault: moduleNamespace.default != null,
      exportCount: Object.keys(moduleNamespace).length,
    }
  } catch (error) {
    console.error(`Failed to register component ${componentId}:`, error)
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

;(g['~rari'] ??= {}).componentLoader = {
  registerComponent,
}
