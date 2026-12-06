const rsc = (g['~rsc'] ??= {})
rsc.modules ??= {}
const rari = (g['~rari'] ??= {})
rari.serverManifest ??= {}
rari.ssrModules ??= {}

function keyBelongsToComponent(key: string, componentId: string): boolean {
  return (
    key === componentId || key.startsWith(`${componentId}:`) || key.startsWith(`${componentId}#`)
  )
}

function clearManifestStoresForComponent(componentId: string): boolean {
  const serverManifest = (rari.serverManifest ??= {})
  const ssrModules = (rari.ssrModules ??= {})
  let deleted = false

  for (const key of Object.keys(serverManifest)) {
    if (!keyBelongsToComponent(key, componentId)) continue
    delete serverManifest[key]
    deleted = true
  }

  for (const key of Object.keys(ssrModules)) {
    if (!keyBelongsToComponent(key, componentId)) continue
    delete ssrModules[key]
    deleted = true
  }

  return deleted
}

function clearHmrComponent(componentId: string): { success: boolean; deleted: boolean } {
  let deleted = clearManifestStoresForComponent(componentId)

  if (rsc.modules?.[componentId] != null) {
    delete rsc.modules[componentId]
    deleted = true
  }

  return { success: true, deleted }
}

rari.clearHmrComponent = clearHmrComponent
