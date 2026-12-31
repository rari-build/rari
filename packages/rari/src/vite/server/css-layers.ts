export const LAYOUT_CSS_PLACEHOLDER = '/*! rari:layout-css */'

const CSS_LAYER_TOKEN_RE =
  /\\[\s\S]|\/\*(?:[^*]|\*(?!\/))*\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\((?!\s*["'])(?:\\[\s\S]|[^)\\])*\)|(@import)\b|@layer\b((?:\\[\s\S]|\/\*(?:[^*]|\*(?!\/))*\*\/|\/(?!\*)|[^;{}\\/])*)([;{]|$|(?=\}))|[{};]/gi
const CSS_VALUE_TOKEN_RE =
  /\\[\s\S]|\/\*(?:[^*]|\*(?!\/))*\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\((?!\s*["'])(?:\\[\s\S]|[^)\\])*\)|[();]/gi
const IMPORT_SOURCE_RE =
  /^(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\((?!\s*["'])(?:\\[\s\S]|[^)\\])*\)|url\(\s*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')\s*\))/i
const LAYER_USE_RE = /@layer\b|@import\b[^{}]+\blayer\b/i
const LAYER_STATEMENT_RE = /@layer\b(?:\\[\s\S]|[^;{}\\])*(?:;|$|(?=\}))/gi
const LAYER_NAME_RE = /(?:\\(?:[\da-f]{1,6}\s?|[^\da-f])|[^\s,\\])+/gi
const EMPTY_AT_RULE_RE = /@[^;{}]*\{\s*\}/g
const LEADING_COMMENTS_RE = /^(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/)+/

interface LayerScope {
  readonly layer: string | null
  readonly conditions: readonly string[]
}

interface LayerGroup {
  readonly conditions: readonly string[]
  readonly names: string[]
}

const ROOT_SCOPE: LayerScope = { layer: '', conditions: [] }

function withoutComments(css: string): string {
  return css.replace(CSS_VALUE_TOKEN_RE, token => (token.startsWith('/*') ? ' ' : token))
}

function layerNames(list: string): string[] {
  return withoutComments(list).match(LAYER_NAME_RE) ?? []
}

function findOutsideBrackets(css: string, end: ')' | ';', start: number): number {
  let depth = 0
  for (const { 0: token, index } of css.slice(start).matchAll(CSS_VALUE_TOKEN_RE)) {
    if (depth === 0 && token === end) return start + index
    if (token === '(') depth++
    else if (token === ')') depth--
  }
  return css.length
}

function takeFunction(css: string, name: string): { argument: string | null; rest: string } {
  const opening = `${name}(`
  if (css.slice(0, opening.length).toLowerCase() !== opening) return { argument: null, rest: css }
  const close = findOutsideBrackets(css, ')', opening.length)
  return { argument: css.slice(opening.length, close), rest: css.slice(close + 1).trim() }
}

function readLayeredImport(prelude: string): { names: string; conditions: string[] } {
  const css = withoutComments(prelude).trim()
  const source = IMPORT_SOURCE_RE.exec(css)
  const layer = takeFunction(css.slice(source?.[0].length ?? 0).trim(), 'layer')
  const supports = takeFunction(layer.rest, 'supports')
  return {
    names: layer.argument ?? '',
    conditions: [
      ...(supports.argument == null ? [] : [`@supports (${supports.argument})`]),
      ...(supports.rest === '' ? [] : [`@media ${supports.rest}`]),
    ],
  }
}

function blockConditions(prelude: string): string[] {
  const rule = prelude.replace(LEADING_COMMENTS_RE, '').trim()
  return rule.startsWith('@') ? [rule] : []
}

function appliesWithin(outer: readonly string[], inner: readonly string[]): boolean {
  return outer.every((condition, index) => condition === inner[index])
}

function printLayers(conditions: readonly string[], names: readonly string[]): string {
  return conditions.reduceRight(
    (css, condition) => `${condition}{${css}}`,
    `@layer ${names.join(', ')};`,
  )
}

export function cssLayerOrder(css: string): string {
  const groups: LayerGroup[] = []
  const scopes: LayerScope[] = []
  let ruleStart = 0

  const isDeclared = (name: string, conditions: readonly string[]): boolean =>
    groups.some(group => group.names.includes(name) && appliesWithin(group.conditions, conditions))

  const declare = (list: string, { layer, conditions }: LayerScope): string | null => {
    if (layer == null) return null
    const names = layerNames(list).map(name => (layer === '' ? name : `${layer}.${name}`))
    for (const name of names) {
      if (isDeclared(name, conditions)) continue
      const last = groups.at(-1)
      if (
        last?.conditions.length === conditions.length &&
        appliesWithin(last.conditions, conditions)
      )
        last.names.push(name)
      else groups.push({ conditions, names: [name] })
    }
    return names.at(-1) ?? null
  }

  for (const match of css.matchAll(CSS_LAYER_TOKEN_RE)) {
    if (match.index < ruleStart) continue
    const [token] = match
    const layers = match.at(2)
    const scope = scopes.at(-1) ?? ROOT_SCOPE
    const { layer, conditions } = scope

    if (match.at(1) != null) {
      const start = match.index + token.length
      const end = findOutsideBrackets(css, ';', start)
      const imported = readLayeredImport(css.slice(start, end))
      declare(imported.names, { layer, conditions: imported.conditions })
      ruleStart = end + 1
      continue
    }

    if (layers != null) {
      const declared = declare(layers, scope)
      if (match.at(3) === '{') scopes.push({ layer: declared, conditions })
    } else if (token === '{') {
      const prelude = css.slice(ruleStart, match.index)
      scopes.push({ layer, conditions: [...conditions, ...blockConditions(prelude)] })
    } else if (token === '}') {
      scopes.pop()
    } else if (token !== ';') {
      continue
    }
    ruleStart = match.index + token.length
  }

  return groups.map(({ conditions, names }) => printLayers(conditions, names)).join('')
}

export function withoutLayoutCssPlaceholder(css: string): string {
  return css.replaceAll(LAYOUT_CSS_PLACEHOLDER, '').trim()
}

export function usesCssLayers(css: string): boolean {
  return LAYER_USE_RE.test(css)
}

function withoutEmptyAtRules(css: string): string {
  const next = css.replace(EMPTY_AT_RULE_RE, '')
  return next === css ? css : withoutEmptyAtRules(next)
}

export function isOnlyCssLayerOrder(css: string): boolean {
  return (
    usesCssLayers(css) && withoutEmptyAtRules(css.replace(LAYER_STATEMENT_RE, '')).trim() === ''
  )
}
