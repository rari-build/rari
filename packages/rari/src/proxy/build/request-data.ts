import { parseSync } from 'vite-plus'
import { isRecord } from '@/shared/utils/type-guards'

const REQUEST_DATA_PROPERTIES = new Set([
  'cookies',
  'headers',
  'searchParams',
  'geo',
  'ip',
  'method',
  'waitUntil',
])

function hasName(node: unknown, name: string): boolean {
  return isRecord(node) && node.type === 'Identifier' && node.name === name
}

function readKey(node: Readonly<Record<string, unknown>>, key: unknown): unknown {
  if (!isRecord(key)) return undefined
  return node.computed === true || key.type === 'Literal' ? key.value : key.name
}

function isRequestDataKey(key: unknown): boolean {
  return typeof key === 'string' && REQUEST_DATA_PROPERTIES.has(key)
}

function readsRequestDataAt(node: Readonly<Record<string, unknown>>): boolean {
  switch (node.type) {
    case 'AwaitExpression':
      return true
    case 'CallExpression':
      return hasName(node.callee, 'fetch') || hasName(node.callee, 'waitUntil')
    case 'MemberExpression': {
      const key = readKey(node, node.property)
      return isRequestDataKey(key) || (key === 'json' && hasName(node.object, 'RariResponse'))
    }
    case 'ObjectPattern':
      return (
        Array.isArray(node.properties) &&
        node.properties.some(
          (property: unknown) =>
            isRecord(property) && isRequestDataKey(readKey(property, property.key)),
        )
      )
    default:
      return false
  }
}

export function readsRequestData(code: string): boolean {
  const pending: unknown[] = [parseSync('proxy.ts', code).program]
  while (pending.length > 0) {
    const value = pending.pop()
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item)
    } else if (isRecord(value)) {
      if (readsRequestDataAt(value)) return true
      for (const child of Object.values(value)) pending.push(child)
    }
  }
  return false
}
