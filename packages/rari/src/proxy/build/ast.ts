import { parseSync } from 'vite-plus'

export type Program = ReturnType<typeof parseSync>['program']
export type Statement = Program['body'][number]
export type NodeOf<Type extends Statement['type']> = Extract<Statement, { type: Type }>
export type Expression = NodeOf<'ExpressionStatement'>['expression']
export type ObjectProperty = Extract<Expression, { type: 'ObjectExpression' }>['properties'][number]

export function parseProxy(code: string): Program | undefined {
  const { program, errors } = parseSync('proxy.ts', code)
  return errors.length === 0 ? program : undefined
}

// oxlint-disable typescript/prefer-readonly-parameter-types
export function readString(node: Expression): string | undefined {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined
  return undefined
}

export function isIdentifier(node: { readonly type: string }, name: string): boolean {
  return node.type === 'Identifier' && 'name' in node && node.name === name
}

export function unwrapTypes(node: Expression): Expression {
  if (
    node.type === 'ParenthesizedExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression'
  )
    return unwrapTypes(node.expression)
  return node
}
// oxlint-enable typescript/prefer-readonly-parameter-types
