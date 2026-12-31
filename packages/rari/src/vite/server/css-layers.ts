export const LAYOUT_CSS_PLACEHOLDER = '/*! rari:layout-css */'

const CSS_LAYER_TOKEN_RE =
  /\\[\s\S]|\/\*[\s\S]*?\*\/|@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')\s*layer\(((?:\\[\s\S]|[^)\\])*)\)([^;]*)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\([^)"']*\)|@layer\b((?:\\[\s\S]|[^;{}\\])*)([;{])|[{};]/gi
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g
const LAYER_USE_RE = /@layer\b|@import\b[^;]+\blayer\b/i
const LAYER_STATEMENT_RE = /@layer\b(?:\\[\s\S]|[^;{}\\])*(?:;|$)/gi
const LAYER_NAME_RE = /(?:\\(?:[\da-f]{1,6}\s?|[^\da-f])|[^\s,\\])+/gi
const EMPTY_AT_RULE_RE = /@[^;{}]*\{\s*\}/g
const LEADING_COMMENTS_RE = /^(?:\s|\/\*[\s\S]*?\*\/)+/
const IMPORT_SUPPORTS_RE = /^supports\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/i

interface LayerScope {
  readonly layer: string | null
  readonly conditions: readonly string[]
}

interface LayerGroup {
  readonly conditions: readonly string[]
  readonly names: string[]
}

const ROOT_SCOPE: LayerScope = { layer: '', conditions: [] }

function layerNames(list: string): string[] {
  return list.replace(CSS_COMMENT_RE, '').match(LAYER_NAME_RE) ?? []
}

function importConditions(modifiers: string): string[] {
  const rest = modifiers.replace(CSS_COMMENT_RE, ' ').trim()
  const supports = IMPORT_SUPPORTS_RE.exec(rest)
  const media = rest.slice(supports?.[0].length ?? 0).trim()
  return [
    ...(supports ? [`@supports (${supports[1]})`] : []),
    ...(media === '' ? [] : [`@media ${media}`]),
  ]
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
    const [token] = match
    const imported = match.at(1)
    const layers = match.at(3) ?? ''
    const end = match.at(4)
    const scope = scopes.at(-1) ?? ROOT_SCOPE
    const { layer, conditions } = scope

    if (imported != null) {
      declare(imported, { layer, conditions: importConditions(match.at(2) ?? '') })
    } else if (end === '{') {
      scopes.push({ layer: declare(layers, scope), conditions })
    } else if (end === ';') {
      declare(layers, scope)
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
