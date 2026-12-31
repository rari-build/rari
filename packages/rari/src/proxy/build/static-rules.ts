import type { ProxyRule } from '@/proxy/http/types'
import { parseSync } from 'vite-plus'

type Program = ReturnType<typeof parseSync>['program']
type Statement = Program['body'][number]
type NodeOf<Type extends Statement['type']> = Extract<Statement, { type: Type }>
type Expression = NodeOf<'ExpressionStatement'>['expression']
type VariableDeclaration = NodeOf<'VariableDeclaration'>
type ObjectProperty = Extract<Expression, { type: 'ObjectExpression' }>['properties'][number]
type ArrayElement = Extract<Expression, { type: 'ArrayExpression' }>['elements'][number]

interface PathBinding {
  readonly name: string
  readonly isTrimmed: boolean
}

interface PathSources {
  readonly binding: PathBinding
  readonly paths: readonly string[]
}

interface ProxyFunction {
  readonly requestName: string | undefined
  readonly body: readonly Statement[]
}

export type StaticRulesResult =
  | { readonly rules: readonly ProxyRule[] }
  | { readonly dynamicAt: number }

export const CONFIG_OBJECT_EXPORT_REGEX = /export\s+const\s+config(?:\s*:\s*[\w$.]+)?\s*=\s*\{/

const TRAILING_SLASH_PATTERNS = new Set(['\\/$', '\\/+$'])
const RESERVED_NAMES = new Set(['RariResponse', 'URL'])
const INERT_DECLARATIONS = new Set<Statement['type']>([
  'FunctionDeclaration',
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
])
const INERT_EXPRESSIONS = new Set<Expression['type']>([
  'Literal',
  'Identifier',
  'ArrowFunctionExpression',
  'FunctionExpression',
])
const PLACEHOLDER_ORIGIN = 'http://rari.invalid'

// oxlint-disable typescript/prefer-readonly-parameter-types
function unwrap(node: Expression): Expression {
  return node.type === 'ParenthesizedExpression' ? unwrap(node.expression) : node
}

function readString(node: Expression): string | undefined {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined
  return undefined
}

function isIdentifier(node: { readonly type: string }, name: string): boolean {
  return node.type === 'Identifier' && 'name' in node && node.name === name
}

function readMember(node: Expression): { object: Expression; property: string } | undefined {
  if (node.type !== 'MemberExpression' || node.computed || node.optional) return undefined
  if (node.property.type !== 'Identifier') return undefined
  return { object: node.object, property: node.property.name }
}

function isMemberOf(node: Expression, object: string, property: string): boolean {
  const member = readMember(node)
  return member?.property === property && isIdentifier(member.object, object)
}

function readMethodCall(
  node: Expression,
): { object: Expression; method: string; args: readonly Expression[] } | undefined {
  if (node.type !== 'CallExpression' || node.optional) return undefined
  const member = readMember(node.callee)
  if (member == null) return undefined
  const args: Expression[] = []
  for (const arg of node.arguments) {
    if (arg.type === 'SpreadElement') return undefined
    args.push(arg)
  }
  return { object: member.object, method: member.property, args }
}

function readNewUrlArguments(node: Expression): readonly Expression[] | undefined {
  if (node.type !== 'NewExpression' || !isIdentifier(node.callee, 'URL')) return undefined
  const args: Expression[] = []
  for (const arg of node.arguments) {
    if (arg.type === 'SpreadElement') return undefined
    args.push(arg)
  }
  return args
}

function isRequestUrl(node: Expression, requestName: string): boolean {
  if (isMemberOf(node, requestName, 'rariUrl')) return true
  const args = readNewUrlArguments(node)
  return args?.length === 1 && isMemberOf(args[0], requestName, 'url')
}

function isRequestPathname(node: Expression, requestName: string): boolean {
  const member = readMember(node)
  return member?.property === 'pathname' && isRequestUrl(member.object, requestName)
}

function resolvePath(
  node: Expression,
  requestName: string,
  bindings: readonly PathBinding[],
): PathBinding | undefined {
  if (isRequestPathname(node, requestName)) return { name: '', isTrimmed: false }
  if (node.type === 'Identifier') return bindings.find(binding => binding.name === node.name)
  return undefined
}

function isTrailingSlashRemoval(args: readonly Expression[]): boolean {
  if (args.length !== 2 || readString(args[1]) !== '') return false
  const [pattern] = args
  return (
    pattern.type === 'Literal' &&
    'regex' in pattern &&
    pattern.regex.flags === '' &&
    TRAILING_SLASH_PATTERNS.has(pattern.regex.pattern)
  )
}

function readPathBinding(
  statement: VariableDeclaration,
  requestName: string,
  bindings: readonly PathBinding[],
): PathBinding | undefined {
  if (statement.declarations.length !== 1) return undefined
  const [{ id, init }] = statement.declarations
  if (init == null) return undefined

  if (id.type === 'ObjectPattern') {
    if (id.properties.length !== 1 || !isRequestUrl(init, requestName)) return undefined
    const [property] = id.properties
    if (property.type !== 'Property' || property.computed) return undefined
    if (!isIdentifier(property.key, 'pathname') || property.value.type !== 'Identifier')
      return undefined
    return { name: property.value.name, isTrimmed: false }
  }

  if (id.type !== 'Identifier') return undefined
  const source = resolvePath(init, requestName, bindings)
  if (source != null) return { name: id.name, isTrimmed: source.isTrimmed }

  const call = readMethodCall(init)
  if (call?.method !== 'replace' || !isTrailingSlashRemoval(call.args)) return undefined
  return resolvePath(call.object, requestName, bindings) != null
    ? { name: id.name, isTrimmed: true }
    : undefined
}

function readPathList(node: Expression): readonly string[] | undefined {
  if (node.type !== 'ArrayExpression' || node.elements.length === 0) return undefined
  const paths: string[] = []
  for (const element of node.elements) {
    if (element == null || element.type === 'SpreadElement') return undefined
    const path = readString(element)
    if (path == null) return undefined
    paths.push(path)
  }
  return paths
}

function isExactSource(path: string, binding: PathBinding): boolean {
  if (path === '/') return !binding.isTrimmed
  if (!path.startsWith('/') || path.endsWith('/') || path.includes('//')) return false
  return URL.parse(path, PLACEHOLDER_ORIGIN)?.pathname === path
}

function readPathSources(
  condition: Expression,
  requestName: string,
  bindings: readonly PathBinding[],
): readonly string[] | undefined {
  const paths: string[] = []
  const pending = [condition]

  for (let next = pending.pop(); next != null; next = pending.pop()) {
    const node = unwrap(next)
    if (node.type === 'LogicalExpression') {
      if (node.operator !== '||') return undefined
      pending.push(node.right, node.left)
      continue
    }

    const sources = readPathTest(node, requestName, bindings)
    if (sources?.paths.every(path => isExactSource(path, sources.binding)) !== true)
      return undefined
    paths.push(...sources.paths)
  }

  return paths
}

function readPathTest(
  node: Expression,
  requestName: string,
  bindings: readonly PathBinding[],
): PathSources | undefined {
  if (node.type === 'BinaryExpression') {
    if (node.operator !== '===' && node.operator !== '==') return undefined
    const path = readString(node.left) ?? readString(node.right)
    const binding =
      resolvePath(node.left, requestName, bindings) ??
      resolvePath(node.right, requestName, bindings)
    return path != null && binding != null ? { binding, paths: [path] } : undefined
  }

  const call = readMethodCall(node)
  if (call?.method !== 'includes' || call.args.length !== 1) return undefined
  const binding = resolvePath(call.args[0], requestName, bindings)
  const paths = readPathList(call.object)
  return binding != null && paths != null ? { binding, paths } : undefined
}

function isExactDestination(destination: string, isRedirect: boolean): boolean {
  const isAbsolute = /^https?:\/\//.test(destination)
  if (isAbsolute) return isRedirect && URL.parse(destination)?.href === destination
  if (!destination.startsWith('/') || destination.startsWith('//')) return false

  const url = URL.parse(destination, PLACEHOLDER_ORIGIN)
  if (url == null || url.pathname + url.search + url.hash !== destination) return false
  return url.pathname === '/' || !url.pathname.endsWith('/')
}

function readPermanent(status: Expression | undefined): boolean | undefined {
  if (status == null) return false
  if (status.type !== 'Literal') return undefined
  if (status.value === 308) return true
  return status.value === 307 ? false : undefined
}

function readAction(
  statement: Statement,
  requestName: string,
): Omit<ProxyRule, 'source'> | undefined {
  if (statement.type === 'BlockStatement')
    return statement.body.length === 1 ? readAction(statement.body[0], requestName) : undefined
  if (statement.type !== 'ReturnStatement' || statement.argument == null) return undefined

  const call = readMethodCall(statement.argument)
  if (call == null || !isIdentifier(call.object, 'RariResponse')) return undefined
  const { method, args } = call
  if (method !== 'redirect' && method !== 'rewrite') return undefined
  const isRedirect = method === 'redirect'
  if (args.length < 1 || args.length > (isRedirect ? 2 : 1)) return undefined

  const urlArgs = readNewUrlArguments(args[0])
  if (urlArgs?.length !== 2 || !isMemberOf(urlArgs[1], requestName, 'url')) return undefined
  const destination = readString(urlArgs[0])
  if (destination == null || !isExactDestination(destination, isRedirect)) return undefined
  if (!isRedirect) return { type: 'rewrite', destination }

  const permanent = readPermanent(args.at(1))
  return permanent != null ? { type: 'redirect', destination, permanent } : undefined
}

function isPassThrough(statement: Statement): boolean {
  if (statement.type !== 'ReturnStatement' || statement.argument == null) return false
  const call = readMethodCall(statement.argument)
  return (
    call?.method === 'next' && call.args.length === 0 && isIdentifier(call.object, 'RariResponse')
  )
}

function readFunction(node: {
  readonly params: ReadonlyArray<{ readonly type: string }>
  readonly body: { readonly type: string } | null
}): ProxyFunction | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion parser output, narrowed by type below
  const body = node.body as Statement | null
  if (body?.type !== 'BlockStatement') return undefined
  const names: string[] = []
  for (const param of node.params) {
    if (param.type !== 'Identifier' || !('name' in param) || typeof param.name !== 'string')
      return undefined
    names.push(param.name)
  }
  return { requestName: names.at(0), body: body.body }
}

function readProxyExport(statement: Statement): ProxyFunction | undefined {
  if (statement.type !== 'ExportNamedDeclaration' || statement.declaration == null) return undefined
  const { declaration } = statement

  if (declaration.type === 'FunctionDeclaration')
    return declaration.id?.name === 'proxy' && !declaration.generator
      ? readFunction(declaration)
      : undefined
  if (declaration.type !== 'VariableDeclaration' || declaration.kind !== 'const') return undefined

  const [{ id, init }] = declaration.declarations
  if (declaration.declarations.length !== 1 || !isIdentifier(id, 'proxy')) return undefined
  if (init?.type === 'ArrowFunctionExpression') return readFunction(init)
  if (init?.type === 'FunctionExpression' && !init.generator) return readFunction(init)
  return undefined
}

function declaresReservedName(statement: Statement): boolean {
  const declaration =
    statement.type === 'ExportNamedDeclaration' && statement.declaration != null
      ? statement.declaration
      : statement
  if (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration')
    return declaration.id != null && RESERVED_NAMES.has(declaration.id.name)
  if (declaration.type === 'VariableDeclaration')
    return declaration.declarations.some(
      ({ id }) => id.type !== 'Identifier' || RESERVED_NAMES.has(id.name),
    )
  if (declaration.type === 'ImportDeclaration')
    return declaration.specifiers.some(
      ({ local }) =>
        RESERVED_NAMES.has(local.name) &&
        (local.name === 'URL' || !declaration.source.value.startsWith('rari')),
    )
  return false
}

function isInertProperty(property: ObjectProperty): boolean {
  if (property.type === 'SpreadElement') return isInertExpression(property.argument)
  return !property.computed && isInertExpression(property.value)
}

function isInertElement(element: ArrayElement): boolean {
  if (element == null) return true
  return isInertExpression(element.type === 'SpreadElement' ? element.argument : element)
}

function isInertExpression(node: Expression): boolean {
  if (INERT_EXPRESSIONS.has(node.type)) return true
  if (node.type === 'TemplateLiteral') return node.expressions.length === 0
  if (node.type === 'UnaryExpression') return node.argument.type === 'Literal'
  if (node.type === 'ArrayExpression') return node.elements.every(isInertElement)
  if (node.type === 'ObjectExpression') return node.properties.every(isInertProperty)
  if (
    node.type === 'ParenthesizedExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression'
  )
    return isInertExpression(node.expression)
  return false
}

function isInertDeclaration(node: Statement): boolean {
  if (node.type === 'VariableDeclaration')
    return node.declarations.every(({ init }) => init == null || isInertExpression(init))
  return INERT_DECLARATIONS.has(node.type)
}

function isInertStatement(statement: Statement): boolean {
  if (declaresReservedName(statement)) return false
  if (statement.type === 'ImportDeclaration') return statement.specifiers.length > 0
  if (statement.type !== 'ExportNamedDeclaration') return isInertDeclaration(statement)
  return statement.declaration == null || isInertDeclaration(statement.declaration)
}

function exportsConfig(statement: Statement): boolean {
  if (statement.type !== 'ExportNamedDeclaration') return false
  if (statement.declaration?.type === 'VariableDeclaration')
    return statement.declaration.declarations.some(({ id }) => isIdentifier(id, 'config'))
  return statement.specifiers.some(
    ({ exported }) => (exported.type === 'Literal' ? exported.value : exported.name) === 'config',
  )
}

function isConfigReadable(statement: Statement, code: string): boolean {
  return (
    !exportsConfig(statement) ||
    code.slice(statement.start, statement.end).search(CONFIG_OBJECT_EXPORT_REGEX) === 0
  )
}

function readRulesFromIf(
  statement: Statement,
  requestName: string,
  bindings: readonly PathBinding[],
): readonly ProxyRule[] | undefined {
  if (statement.type !== 'IfStatement' || statement.alternate != null) return undefined
  const sources = readPathSources(statement.test, requestName, bindings)
  const action = readAction(statement.consequent, requestName)
  if (sources == null || action == null) return undefined
  return sources.map(source => Object.assign({ source }, action))
}

function readRules({ requestName = '', body }: ProxyFunction, end: number): StaticRulesResult {
  const bindings: PathBinding[] = []
  const rules: ProxyRule[] = []

  for (const [index, statement] of body.entries()) {
    if (isPassThrough(statement))
      return index === body.length - 1 ? { rules } : { dynamicAt: body[index + 1].start }

    if (statement.type === 'VariableDeclaration') {
      const binding = readPathBinding(statement, requestName, bindings)
      if (binding == null || RESERVED_NAMES.has(binding.name) || binding.name === requestName)
        return { dynamicAt: statement.start }
      bindings.push(binding)
      continue
    }

    const statementRules = readRulesFromIf(statement, requestName, bindings)
    if (statementRules == null) return { dynamicAt: statement.start }
    rules.push(...statementRules)
  }

  return { dynamicAt: end }
}

export function extractStaticRules(code: string): StaticRulesResult {
  const { program, errors } = parseSync('proxy.ts', code)
  if (errors.length > 0) return { dynamicAt: 0 }

  let proxy: ProxyFunction | undefined
  for (const statement of program.body) {
    if (!isInertStatement(statement) || !isConfigReadable(statement, code))
      return { dynamicAt: statement.start }
    proxy ??= readProxyExport(statement)
  }

  return proxy != null ? readRules(proxy, code.length) : { dynamicAt: 0 }
}
// oxlint-enable typescript/prefer-readonly-parameter-types
