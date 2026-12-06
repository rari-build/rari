'use server'

import { revalidatePath, revalidateTag } from '@rari/use-cache/runtime/cache-wrapper'
import { cookies } from 'rari/headers'

function describeValue(value: unknown): string {
  if (value instanceof Map) return `Map(${value.size})`
  if (value instanceof Set) return `Set(${value.size})`
  if (value instanceof Date) return `Date(${value.toISOString()})`
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value)
  if (typeof value === 'string') return `string(${value.length})`
  if (value !== null && typeof value === 'object') return `object(${Object.keys(value).join(',')})`
  return String(value)
}

// oxlint-disable-next-line typescript/require-await
export async function describeActionArgs(...args: readonly unknown[]): Promise<string> {
  return args.map(describeValue).join(' ')
}

// oxlint-disable-next-line typescript/require-await
export async function returnActionDate(): Promise<Date> {
  return new Date(Date.UTC(2026, 0, 2))
}

export async function revalidateActionValues(): Promise<void> {
  await revalidatePath('/action-values')
}

export async function revalidateTargetPath(): Promise<void> {
  await revalidatePath('/action-values/other')
}

export async function revalidateTargetTag(): Promise<void> {
  await revalidateTag('action-values-target')
}

export async function setActionValuesCookie(): Promise<void> {
  const store = await cookies()
  store.set('action-values', String(Date.now()))
}

export async function doNothing(): Promise<void> {}

// oxlint-disable-next-line typescript/require-await
export async function throwActionError(): Promise<void> {
  throw new Error('action failed on purpose')
}

export async function slowAction(): Promise<string> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 6000)
  })
  return 'slept 6000'
}

// oxlint-disable-next-line typescript/require-await
async function renamedAction(): Promise<string> {
  return 'aliased'
}

export { renamedAction as aliasedAction }
export { reexportedAction } from './reexported'
