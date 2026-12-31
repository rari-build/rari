export const LAYOUT_CSS_PLACEHOLDER = '/*! rari:layout-css */'

const CSS_LAYER_TOKEN_RE =
  /\\[\s\S]|\/\*[\s\S]*?\*\/|@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')\s*layer\(([^)]*)\)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\([^)"']*\)|@layer\b([^;{}]*)([;{])|[{}]/gi
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g
const LAYER_USE_RE = /@layer\b|@import\b[^;]+\blayer\b/i
const LAYER_STATEMENT_RE = /@layer\b[^;{}]*(?:;|$)/gi

function layerNames(list: string): string[] {
  return list
    .replace(CSS_COMMENT_RE, '')
    .split(',')
    .map(name => name.trim())
    .filter(name => name !== '')
}

export function cssLayerOrder(css: string): string {
  const order = new Set<string>()
  const scopes: Array<string | null> = []

  const declare = (list: string): string | null => {
    const scope = scopes.length === 0 ? '' : scopes[scopes.length - 1]
    if (scope == null) return null
    const names = layerNames(list).map(name => (scope === '' ? name : `${scope}.${name}`))
    for (const name of names) order.add(name)
    return names.at(-1) ?? null
  }

  for (const match of css.matchAll(CSS_LAYER_TOKEN_RE)) {
    const [token] = match
    const imported = match.at(1)
    const layers = match.at(2) ?? ''
    const end = match.at(3)
    if (imported != null) declare(imported)
    else if (end === '{') scopes.push(declare(layers))
    else if (end === ';') declare(layers)
    else if (token === '{') scopes.push(scopes.length === 0 ? '' : scopes[scopes.length - 1])
    else if (token === '}') scopes.pop()
  }

  return order.size === 0 ? '' : `@layer ${[...order].join(', ')};`
}

export function withoutLayoutCssPlaceholder(css: string): string {
  return css.replaceAll(LAYOUT_CSS_PLACEHOLDER, '').trim()
}

export function usesCssLayers(css: string): boolean {
  return LAYER_USE_RE.test(css)
}

export function isOnlyCssLayerOrder(css: string): boolean {
  return usesCssLayers(css) && css.replace(LAYER_STATEMENT_RE, '').trim() === ''
}
