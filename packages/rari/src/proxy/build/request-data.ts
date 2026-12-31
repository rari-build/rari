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

function readsRequestDataAt(node: Readonly<Record<string, unknown>>): boolean {
  switch (node.type) {
    case 'AwaitExpression':
      return true
    case 'CallExpression':
      return hasName(node.callee, 'fetch') || hasName(node.callee, 'waitUntil')
    case 'MemberExpression': {
      const { object, property, computed } = node
      if (computed === true || !isRecord(property) || typeof property.name !== 'string')
        return false
      return (
        REQUEST_DATA_PROPERTIES.has(property.name) ||
        (property.name === 'json' && hasName(object, 'RariResponse'))
      )
    }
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
