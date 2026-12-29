export type DenoCoreOp = ((...args: readonly unknown[]) => unknown) | undefined

export function getDenoCoreOp(name: string): DenoCoreOp {
  const deno: unknown = Reflect.get(globalThis, 'Deno')
  if (typeof deno !== 'object' || deno === null) return undefined

  const core: unknown = Reflect.get(deno, 'core')
  if (typeof core !== 'object' || core === null) return undefined

  const ops: unknown = Reflect.get(core, 'ops')
  if (typeof ops !== 'object' || ops === null) return undefined

  const fn: unknown = Reflect.get(ops, name)
  if (typeof fn !== 'function') return undefined

  // oxlint-disable-next-line typescript/no-unsafe-return
  return (...args: readonly unknown[]) => Reflect.apply(fn, undefined, args)
}

const SHARED_OPS = {
  get: 'op_use_cache_shared_get',
  set: 'op_use_cache_shared_set',
  delete: 'op_use_cache_shared_delete',
  generation: 'op_use_cache_generation',
  registerTags: 'op_use_cache_tags_register',
  tagKeys: 'op_use_cache_tag_keys',
  activeTags: 'op_use_cache_active_tags',
  revalidations: 'op_use_cache_revalidations',
  revalidateTag: 'op_use_cache_tag_revalidate',
  tagsUnchanged: 'op_use_cache_tags_unchanged',
} as const

export type SharedUseCacheOp = keyof typeof SHARED_OPS

export function getSharedUseCacheOp(op: SharedUseCacheOp): DenoCoreOp {
  return getDenoCoreOp(SHARED_OPS[op])
}

export function hasSharedUseCacheOps(): boolean {
  return Object.values(SHARED_OPS).every(name => typeof getDenoCoreOp(name) === 'function')
}
