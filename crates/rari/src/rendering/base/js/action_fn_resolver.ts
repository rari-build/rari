type ActionFn = (...args: readonly unknown[]) => unknown

const REACT_SERVER_REFERENCE = Symbol.for('react.server.reference')

function parseActionId(id: string): { moduleId: string; exportName: string } {
  const separatorIdx = id.lastIndexOf('#')
  if (separatorIdx === -1) return { moduleId: id, exportName: 'default' }
  return { moduleId: id.slice(0, separatorIdx), exportName: id.slice(separatorIdx + 1) }
}

function resolveActionFn(
  id: string,
  manifest: Partial<
    Readonly<{
      readonly [key: string]: Readonly<{
        readonly id: string
        readonly chunks: readonly string[]
        readonly name?: string
      }>
    }>
  >,
): ActionFn {
  const { moduleId, exportName } = parseActionId(id)
  const entry = manifest[id] ?? manifest[moduleId]
  const ssrModules = g['~rari']?.ssrModules
  const moduleNamespace =
    ssrModules?.[id] ?? (entry ? ssrModules?.[entry.id] : undefined) ?? ssrModules?.[moduleId]
  if (moduleNamespace == null) throw new TypeError(`Server action module "${moduleId}" not found`)

  const fn: unknown = moduleNamespace[entry?.name ?? exportName]
  if (typeof fn !== 'function' || Reflect.get(fn, '$$typeof') !== REACT_SERVER_REFERENCE)
    throw new TypeError(`Server action "${id}" not found`)

  return fn as ActionFn // oxlint-disable-line typescript/no-unsafe-type-assertion
}
