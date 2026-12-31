import type { Expression, ObjectProperty, Program, Statement } from './ast'
import { isIdentifier, readString, unwrapTypes } from './ast'

export interface ConfigMatcher {
  readonly matcher?: string | readonly string[]
  readonly forceRuntime: boolean
}

const NO_MATCHER: ConfigMatcher = { forceRuntime: false }
const UNKNOWN_MATCHER: ConfigMatcher = { forceRuntime: true }
const NATIVE_SEGMENT_REGEX = /^(?!\.{1,2}(?:[:*]|$))(?:[\w.~@-]|:[a-z_]\w*(?![\w*])|\*(?!\*))*$/i
const NATIVE_MODIFIER_SEGMENT_REGEX = /^:[a-z_]\w*[?*+]$/i

function isNativeSegment(segment: string): boolean {
  return NATIVE_SEGMENT_REGEX.test(segment) || NATIVE_MODIFIER_SEGMENT_REGEX.test(segment)
}

function isNativeMatcher(matcher: string): boolean {
  return matcher.startsWith('/') && matcher.split('/').every(isNativeSegment)
}

// oxlint-disable typescript/prefer-readonly-parameter-types
function exportsConfig(statement: Statement): boolean {
  if (statement.type !== 'ExportNamedDeclaration') return false
  if (statement.declaration?.type === 'VariableDeclaration')
    return statement.declaration.declarations.some(({ id }) => isIdentifier(id, 'config'))
  return statement.specifiers.some(
    ({ exported }) => (exported.type === 'Literal' ? exported.value : exported.name) === 'config',
  )
}

function readConstant(statement: Statement, name: string): Expression | undefined {
  const declaration =
    statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
  if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') return undefined
  return declaration.declarations.find(({ id }) => isIdentifier(id, name))?.init ?? undefined
}

function readKey(property: Exclude<ObjectProperty, { type: 'SpreadElement' }>): string | undefined {
  const { key, computed } = property
  if (key.type === 'PrivateIdentifier') return undefined
  if (!computed && key.type === 'Identifier') return key.name
  return readString(key)
}

function readMatcherValue(value: Expression): ConfigMatcher {
  const node = unwrapTypes(value)
  if (node.type !== 'ArrayExpression') {
    const matcher = readString(node)
    return matcher != null && isNativeMatcher(matcher)
      ? { matcher, forceRuntime: false }
      : UNKNOWN_MATCHER
  }

  const matcher: string[] = []
  for (const element of node.elements) {
    if (element == null || element.type === 'SpreadElement') return UNKNOWN_MATCHER
    const item = readString(unwrapTypes(element))
    if (item == null || !isNativeMatcher(item)) return UNKNOWN_MATCHER
    matcher.push(item)
  }
  return matcher.length > 0 ? { matcher, forceRuntime: false } : UNKNOWN_MATCHER
}

function readMatcherProperty(
  property: Exclude<ObjectProperty, { type: 'SpreadElement' }>,
  program: Program,
): ConfigMatcher {
  if (property.computed || property.method || property.kind !== 'init') return UNKNOWN_MATCHER
  if (!property.shorthand) return readMatcherValue(property.value)

  const value = program.body
    .map(statement => readConstant(statement, 'matcher'))
    .find(constant => constant != null)
  return value != null ? readMatcherValue(value) : UNKNOWN_MATCHER
}

export function readConfigMatcher(program: Program): ConfigMatcher {
  const statement = program.body.find(exportsConfig)
  if (statement == null) return NO_MATCHER

  const init = readConstant(statement, 'config')
  const config = init != null ? unwrapTypes(init) : undefined
  if (config?.type !== 'ObjectExpression') return UNKNOWN_MATCHER

  let result = NO_MATCHER
  for (const property of config.properties) {
    if (property.type === 'SpreadElement') return UNKNOWN_MATCHER
    const key = readKey(property)
    if (key == null && property.computed) return UNKNOWN_MATCHER
    if (key === '__proto__' && !property.computed) return UNKNOWN_MATCHER
    if (key === 'matcher') result = readMatcherProperty(property, program)
  }
  return result
}
// oxlint-enable typescript/prefer-readonly-parameter-types
