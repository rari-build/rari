import { AsyncLocalStorage } from 'node:async_hooks'
import { vi } from 'vite-plus/test'
import { isThenable } from '../../helpers/is-thenable'

export type DenoOps = Record<string, (...args: readonly any[]) => unknown>

export function createSharedOps(): DenoOps {
  const values = new Map<string, string>()
  const generations = new Map<string, number>()
  const tagKeys = new Map<string, Set<string>>()
  const keyTags = new Map<string, Set<string>>()
  const tagRevalidatedAt = new Map<string, number>()
  let revalidations = 0

  const forgetTags = (key: string) => {
    for (const tag of keyTags.get(key) ?? []) {
      tagKeys.get(tag)?.delete(key)
      if (tagKeys.get(tag)?.size === 0) tagKeys.delete(tag)
    }
    keyTags.delete(key)
  }

  return {
    op_use_cache_shared_get: (key: string) => values.get(key) ?? null,
    op_use_cache_shared_set: (key: string, json: string, ttlMs: number) => {
      if (Number.isFinite(ttlMs) && ttlMs <= 0) values.delete(key)
      else values.set(key, json)
    },
    op_use_cache_shared_delete: (key: string) => {
      values.delete(key)
      forgetTags(key)
      generations.set(key, (generations.get(key) ?? 0) + 1)
    },
    op_use_cache_generation: (key: string) => `0:${generations.get(key) ?? 0}`,
    op_use_cache_revalidations: () => revalidations,
    op_use_cache_tag_revalidate: (tag: string) => {
      revalidations += 1
      tagRevalidatedAt.set(tag, revalidations)
    },
    op_use_cache_tags_unchanged: (tags: readonly string[], since: number) =>
      tags.every(tag => (tagRevalidatedAt.get(tag) ?? 0) <= since),
    op_use_cache_tags_register: (key: string, tags: readonly string[]) => {
      forgetTags(key)
      if (tags.length === 0) return
      keyTags.set(key, new Set(tags))
      for (const tag of tags) {
        const keys = tagKeys.get(tag) ?? new Set<string>()
        keys.add(key)
        tagKeys.set(tag, keys)
      }
    },
    op_use_cache_tag_keys: (tag: string) => [...(tagKeys.get(tag) ?? [])],
    op_use_cache_active_tags: () => [...tagKeys.keys()],
  }
}

interface RemoteEntry {
  readonly version: string
  readonly tags: readonly string[]
  readonly value: string
}

export function createRemoteStore() {
  const entries = new Map<string, RemoteEntry>()
  const tagRevalidatedAt = new Map<string, number>()
  let revalidations = 0
  let reachable = true

  const version = () => `epoch/${revalidations}`
  const isCurrent = (entry: RemoteEntry) =>
    entry.tags.every(tag => (tagRevalidatedAt.get(tag) ?? 0) <= Number(entry.version.split('/')[1]))
  const connect = (): DenoOps => {
    const undelivered = new Set<string>()
    const reach = async () => {
      await Promise.resolve()
      if (!reachable) throw new Error('redis unreachable')
      for (const tag of undelivered) {
        revalidations += 1
        tagRevalidatedAt.set(tag, revalidations)
      }
      undelivered.clear()
    }

    return {
      op_use_cache_remote_handler: () => 'redis',
      op_cache_remote_read: async (key: string) => {
        await reach()
        const entry = entries.get(key)
        const hit = entry && isCurrent(entry) ? { value: entry.value, tags: entry.tags } : null
        return { version: version(), hit }
      },
      op_cache_remote_write: async (
        key: string,
        value: string,
        _ttlMs: number,
        tags: readonly string[],
        since: string,
      ) => {
        await reach()
        const entry = { version: since, tags, value }
        if (isCurrent(entry)) entries.set(key, entry)
      },
      op_cache_remote_delete: async (key: string) => {
        await reach()
        entries.delete(key)
      },
      op_cache_remote_version: async () => {
        await reach()
        return version()
      },
      op_cache_remote_revalidate_tag: async (tag: string) => {
        undelivered.add(tag)
        await reach().catch(() => {})
      },
    }
  }

  return {
    connect,
    setReachable: (next: boolean) => {
      reachable = next
    },
  }
}

const currentProcess = new AsyncLocalStorage<DenoOps>()

export interface FakeProcess {
  readonly isolate: Isolate
  readonly run: <T>(fn: () => T) => T
}

export async function startProcess(remoteOps: Readonly<DenoOps>): Promise<FakeProcess> {
  const ops = { ...createSharedOps(), ...remoteOps }
  Object.defineProperty(globalThis, 'Deno', {
    configurable: true,
    get: () => ({ core: { ops: currentProcess.getStore() ?? {} } }),
  })
  const isolate = await loadIsolate()
  return { isolate, run: fn => currentProcess.run(ops, fn) }
}

export async function settleTimers(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0)
  })
}

export type Isolate = Readonly<
  typeof import('../../../packages/use-cache/src/runtime/cache-wrapper')
>

export async function loadIsolate(): Promise<Isolate> {
  vi.resetModules()
  return import('../../../packages/use-cache/src/runtime/cache-wrapper')
}

export async function callCached(
  isolate: Isolate,
  id: string,
  fn: () => unknown,
  kind = 'default',
): Promise<unknown> {
  try {
    return isolate.$$cache__(kind, id, 0, fn, [])
  } catch (thrown) {
    if (isThenable(thrown)) return thrown
    throw thrown
  }
}

function createGate() {
  let open = () => {}
  const opened = new Promise<void>(resolve => {
    open = resolve
  })
  return { open, opened }
}

export function createDatabase(initial: unknown) {
  let row = initial
  return {
    update: (next: unknown) => {
      row = next
    },
    cachedRead:
      (isolate: Isolate, ...tags: readonly string[]) =>
      () => {
        isolate.cacheTag(...tags)
        return row
      },
    pausedCachedRead: (isolate: Isolate, ...tags: readonly string[]) => {
      const hasRead = createGate()
      const mayFinish = createGate()
      const fn = async () => {
        const value = row
        hasRead.open()
        await mayFinish.opened
        isolate.cacheTag(...tags)
        return value
      }
      return { fn, hasRead: hasRead.opened, finish: mayFinish.open }
    },
  }
}
