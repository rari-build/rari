// oxlint-disable typescript/prefer-readonly-parameter-types
import type { Plugin } from 'vite-plus'
import type {
  Font,
  FontDisplay,
  GoogleFontOptions,
  LocalFontOptions,
  ResolvedFontFace,
} from '../types'
import type { FallbackFontName } from './metrics'
import type { JsonValue } from './parse-options'
import fs from 'node:fs'
import path from 'node:path'
import { fromBuffer } from '@capsizecss/unpack'
import {
  classNameFromHash,
  hashedFontFileName,
  isTrackedFontPublicUrl,
  publicFontUrl,
} from './assets'
import { buildFontFamilyStack, fontMimeType, serializeFontFaceRule } from './css'
import {
  fontPreloadMarker,
  googleExportNameToFamily,
  resolveGoogleFontFaces,
} from './google-loader'
import { resolveLocalFontFaces } from './local-resolve'
import {
  categoryFallback,
  computeFallbackOverrides,
  cssGenericFromCategory,
  loadMetricsForFamily,
} from './metrics'
import { extractObjectLiteral } from './parse-options'
import { contentHash, resolvePluginPaths } from './utils'

const LOCAL_ID = '@rari/font/local'
const GOOGLE_ID = '@rari/font/google'
const CSS_PREFIX = '\0rari-font-css:'
const CSS_ID_FILTER = new RegExp(`^${CSS_PREFIX}`)
const FONT_EXT_RE = /\.(?:woff2?|ttf|otf)$/i

export interface FontTransformResult {
  readonly code: string
  readonly cssModules: ReadonlyArray<{ readonly id: string; readonly css: string }>
  readonly assets: ReadonlyArray<{ readonly fileName: string; readonly source: Buffer }>
  readonly preloadUrls: readonly string[]
}

interface PreparedFont {
  readonly font: Font
  readonly css: string
  readonly cssId: string
  readonly assets: ReadonlyArray<{ readonly fileName: string; readonly source: Buffer }>
  readonly preloadUrls: readonly string[]
}

function asStringArray(value: JsonValue | undefined): string[] | undefined {
  if (value == null) return undefined
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

function asFontDisplay(value: JsonValue | undefined): FontDisplay | undefined {
  if (
    value === 'auto' ||
    value === 'block' ||
    value === 'swap' ||
    value === 'fallback' ||
    value === 'optional'
  ) {
    return value
  }
  return undefined
}

function asLocalOptions(value: Record<string, JsonValue>): LocalFontOptions {
  const srcValue = value.src
  let src: LocalFontOptions['src']
  if (typeof srcValue === 'string') {
    src = srcValue
  } else if (Array.isArray(srcValue)) {
    src = srcValue.map(entry => {
      if (typeof entry === 'string') return { path: entry }
      if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('@rari/font/local: invalid src entry')
      }
      const pathValue = entry.path
      if (typeof pathValue !== 'string')
        throw new TypeError('@rari/font/local: src.path must be a string')
      return {
        path: pathValue,
        weight:
          typeof entry.weight === 'string' || typeof entry.weight === 'number'
            ? entry.weight
            : undefined,
        style: typeof entry.style === 'string' ? entry.style : undefined,
      }
    })
  } else {
    throw new TypeError('@rari/font/local: `src` is required')
  }

  return {
    src,
    display: asFontDisplay(value.display),
    weight:
      typeof value.weight === 'string' || typeof value.weight === 'number'
        ? value.weight
        : undefined,
    style: typeof value.style === 'string' ? value.style : undefined,
    variable: typeof value.variable === 'string' ? value.variable : undefined,
    preload: typeof value.preload === 'boolean' ? value.preload : undefined,
    fallback: asStringArray(value.fallback),
    adjustFontFallback:
      value.adjustFontFallback === false
        ? false
        : value.adjustFontFallback === 'Arial' || value.adjustFontFallback === 'Times New Roman'
          ? value.adjustFontFallback
          : undefined,
    declarations: asDeclarations(value.declarations),
  }
}

function asDeclarations(
  value: JsonValue | undefined,
): LocalFontOptions['declarations'] | undefined {
  if (!Array.isArray(value)) return undefined
  const declarations: Array<{ prop: string; value: string }> = []
  for (const entry of value) {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const prop = entry.prop
    const declValue = entry.value
    if (typeof prop === 'string' && typeof declValue === 'string') {
      declarations.push({ prop, value: declValue })
    }
  }
  return declarations.length > 0 ? declarations : undefined
}

function asGoogleOptions(value: Record<string, JsonValue>): GoogleFontOptions {
  const weight = value.weight
  const style = value.style
  return {
    weight:
      typeof weight === 'string' || typeof weight === 'number'
        ? weight
        : Array.isArray(weight)
          ? weight.filter(
              (item): item is string | number =>
                typeof item === 'string' || typeof item === 'number',
            )
          : undefined,
    style:
      typeof style === 'string'
        ? style
        : Array.isArray(style)
          ? style.filter((item): item is string => typeof item === 'string')
          : undefined,
    subsets: asStringArray(value.subsets),
    display: asFontDisplay(value.display),
    variable: typeof value.variable === 'string' ? value.variable : undefined,
    preload: typeof value.preload === 'boolean' ? value.preload : undefined,
    fallback: asStringArray(value.fallback),
    adjustFontFallback:
      typeof value.adjustFontFallback === 'boolean' ? value.adjustFontFallback : undefined,
    axes: asStringArray(value.axes),
  }
}

function findClosingParen(source: string, openParenIndex: number): number {
  let depth = 0
  for (let i = openParenIndex; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

async function metricsFromFontFile(filePath: string): Promise<{
  readonly ascent: number
  readonly descent: number
  readonly lineGap: number
  readonly unitsPerEm: number
  readonly xWidthAvg: number
} | null> {
  try {
    const unpacked = await fromBuffer(fs.readFileSync(filePath))
    return {
      ascent: unpacked.ascent,
      descent: unpacked.descent,
      lineGap: unpacked.lineGap,
      unitsPerEm: unpacked.unitsPerEm,
      xWidthAvg: unpacked.xWidthAvg,
    }
  } catch {
    return null
  }
}

async function resolveFontFallbackAdjustment(
  primary: ResolvedFontFace,
  family: string,
): Promise<{
  readonly overrides: ReturnType<typeof computeFallbackOverrides> | null
  readonly metrics: Awaited<ReturnType<typeof loadMetricsForFamily>>
}> {
  let metrics = await loadMetricsForFamily(family)
  if (primary.adjustFontFallback === false) return { overrides: null, metrics }

  let fallbackName: FallbackFontName | null =
    primary.adjustFontFallback === 'Arial' || primary.adjustFontFallback === 'Times New Roman'
      ? primary.adjustFontFallback
      : null

  metrics ??= await metricsFromFontFile(primary.filePaths[0])
  if (metrics == null) return { overrides: null, metrics }

  fallbackName ??= categoryFallback(metrics.category)
  return { overrides: computeFallbackOverrides(metrics, fallbackName), metrics }
}

function serializeFallbackFontFace(
  family: string,
  overrides: ReturnType<typeof computeFallbackOverrides> | null,
): string {
  if (overrides == null) return ''
  return (
    `@font-face {\n` +
    `  font-family: "${family} Fallback";\n` +
    `  src: local("${overrides.fallbackFont}");\n` +
    `  ascent-override: ${overrides.ascentOverride};\n` +
    `  descent-override: ${overrides.descentOverride};\n` +
    `  line-gap-override: ${overrides.lineGapOverride};\n` +
    `  size-adjust: ${overrides.sizeAdjust};\n` +
    `}\n`
  )
}

async function prepareFaces(
  faces: ResolvedFontFace[],
  assetsDir: string,
  family: string,
): Promise<PreparedFont> {
  const assets: Array<{ fileName: string; source: Buffer }> = []
  const emittedFaces: ResolvedFontFace[] = []
  const hashParts: string[] = []

  for (const face of faces) {
    if (face.filePaths.length === 0) continue
    const filePath = face.filePaths[0]
    const source = fs.readFileSync(filePath)
    const hash = contentHash(source)
    hashParts.push(hash)
    const fileName = hashedFontFileName(filePath, hash, assetsDir)
    assets.push({ fileName, source })
    emittedFaces.push({
      ...face,
      family,
      src: [{ url: publicFontUrl(fileName), format: face.src[0]?.format ?? 'woff2' }],
    })
  }

  if (emittedFaces.length === 0) throw new Error('@rari/font: no font files resolved')

  const primary = emittedFaces[0]
  const optionsIdentity = JSON.stringify({
    display: primary.display,
    weight: emittedFaces.map(face => face.weight),
    style: emittedFaces.map(face => face.style),
    fallback: primary.fallback ?? null,
    adjustFontFallback: primary.adjustFontFallback ?? null,
    declarations: primary.declarations ?? null,
    unicodeRange: emittedFaces.map(face => face.unicodeRange ?? null),
    variable: primary.variable ?? null,
  })
  const idHash = contentHash(`${hashParts.join('|')}|${family}|${optionsIdentity}`)
  const className = classNameFromHash('rari_font', idHash)
  const variableClassName =
    primary.variable != null ? classNameFromHash('rari_font_var', idHash) : null

  const adjusted = await resolveFontFallbackAdjustment(primary, family)
  const overrides = adjusted.overrides
  const metrics = adjusted.metrics

  let css = ''
  for (const face of emittedFaces) {
    css += serializeFontFaceRule(face)
  }
  css += serializeFallbackFontFace(family, overrides)

  const stack = buildFontFamilyStack(
    family,
    primary.fallback,
    overrides != null,
    cssGenericFromCategory(metrics?.category),
  )
  css += `.${className} {\n  font-family: ${stack};\n}\n`
  if (primary.variable != null && variableClassName != null) {
    css += `.${variableClassName} {\n  ${primary.variable}: ${stack};\n}\n`
  }

  const weightNumber = Number(primary.weight)
  const font: Font = {
    className,
    style: {
      fontFamily: stack,
      fontWeight: Number.isFinite(weightNumber) ? weightNumber : primary.weight,
      fontStyle: primary.style === 'normal' ? undefined : primary.style,
    },
    variable: variableClassName ?? undefined,
  }

  const preloadUrls = emittedFaces
    .filter(face => face.preload)
    .flatMap(face => face.src.map(entry => entry.url))
    .filter(url => url !== '')

  return {
    font,
    css,
    cssId: `${CSS_PREFIX}${idHash}.css`,
    assets,
    preloadUrls,
  }
}

function buildCodeSpanMask(code: string): boolean[] {
  const isCode: boolean[] = []
  for (let i = 0; i < code.length; i += 1) isCode.push(true)
  const markNonCode = (from: number, to: number) => {
    for (let j = from; j < to; j += 1) isCode[j] = false
  }

  let i = 0
  while (i < code.length) {
    const next = advancePastNonCodeSpan(code, i)
    if (next != null) {
      markNonCode(i, next)
      i = next
      continue
    }
    i += 1
  }

  return isCode
}

function advancePastNonCodeSpan(code: string, i: number): number | null {
  const ch = code.charCodeAt(i)
  if (ch === 47 && code.charCodeAt(i + 1) === 47) {
    const nl = code.indexOf('\n', i + 2)
    return nl === -1 ? code.length : nl
  }
  if (ch === 47 && code.charCodeAt(i + 1) === 42) {
    const end = code.indexOf('*/', i + 2)
    return end === -1 ? code.length : end + 2
  }
  if (ch === 34 || ch === 39 || ch === 96) return skipStringOrTemplate(code, i)
  return null
}

function parseImportBindings(
  code: string,
  moduleId: string,
): {
  names: Array<{ imported: string; local: string }>
  defaultNames: string[]
  statements: Array<{ start: number; end: number }>
} {
  const isCode = buildCodeSpanMask(code)
  const escaped = moduleId.replaceAll('/', '\\/')
  const mixedRe = new RegExp(
    `import\\s+(\\w+)\\s*,\\s*\\{([^}]+)\\}\\s*from\\s*['"]${escaped}['"]`,
    'g',
  )
  const namedRe = new RegExp(`import\\s*\\{([^}]+)\\}\\s*from\\s*['"]${escaped}['"]`, 'g')
  const defRe = new RegExp(`import\\s+(\\w+)\\s*from\\s*['"]${escaped}['"]`, 'g')

  const parseNamed = (body: string) =>
    body
      .split(',')
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => {
        const pieces = part.split(/\s+as\s+/)
        const imported = pieces[0]?.trim() ?? ''
        const local = pieces[1]?.trim() ?? imported
        return { imported, local }
      })
      .filter(entry => entry.imported !== '' && entry.local !== '')

  const names: Array<{ imported: string; local: string }> = []
  const defaultNames: string[] = []
  const statements: Array<{ start: number; end: number }> = []
  const covers = (index: number) =>
    statements.some(statement => index >= statement.start && index < statement.end)

  for (const match of code.matchAll(mixedRe)) {
    if (!isCode[match.index] || covers(match.index)) continue
    statements.push({ start: match.index, end: match.index + match[0].length })
    defaultNames.push(match[1])
    names.push(...parseNamed(match[2]))
  }
  for (const match of code.matchAll(namedRe)) {
    if (!isCode[match.index] || covers(match.index)) continue
    statements.push({ start: match.index, end: match.index + match[0].length })
    names.push(...parseNamed(match[1]))
  }
  for (const match of code.matchAll(defRe)) {
    if (!isCode[match.index] || covers(match.index)) continue
    statements.push({ start: match.index, end: match.index + match[0].length })
    defaultNames.push(match[1])
  }

  return {
    names: names.filter(entry => entry.imported !== ''),
    defaultNames: defaultNames.filter(name => name !== ''),
    statements,
  }
}

function hasUnsupportedFontImport(code: string, moduleId: string): boolean {
  const isCode = buildCodeSpanMask(code)
  const escaped = moduleId.replaceAll('/', '\\/')
  const namespaceRe = new RegExp(`import\\s+\\*\\s+as\\s+\\w+\\s+from\\s*['"]${escaped}['"]`, 'g')
  const sideEffectRe = new RegExp(`import\\s*['"]${escaped}['"]`, 'g')
  for (const match of code.matchAll(namespaceRe)) {
    if (isCode[match.index]) return true
  }
  for (const match of code.matchAll(sideEffectRe)) {
    if (isCode[match.index]) return true
  }
  return false
}

function serializeFont(font: Font): string {
  const styleEntries = [
    `fontFamily: ${JSON.stringify(font.style.fontFamily)}`,
    font.style.fontWeight != null ? `fontWeight: ${JSON.stringify(font.style.fontWeight)}` : null,
    font.style.fontStyle != null ? `fontStyle: ${JSON.stringify(font.style.fontStyle)}` : null,
  ].filter(Boolean)
  const variableLine =
    font.variable != null ? `  variable: ${JSON.stringify(font.variable)},\n` : ''
  return `{\n  className: ${JSON.stringify(font.className)},\n  style: { ${styleEntries.join(', ')} },\n${variableLine}}`
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 36 ||
    code === 95 ||
    code >= 128
  )
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57)
}

function skipLineComment(code: string, start: number): number {
  const nl = code.indexOf('\n', start + 2)
  return nl === -1 ? code.length : nl + 1
}

function skipBlockComment(code: string, start: number): number {
  const end = code.indexOf('*/', start + 2)
  return end === -1 ? code.length : end + 2
}

function skipTemplateExpression(code: string, start: number): number {
  let i = start
  let depth = 1
  while (i < code.length && depth > 0) {
    const inner = code.charCodeAt(i)
    if (inner === 34 || inner === 39 || inner === 96) {
      i = skipStringOrTemplate(code, i)
      continue
    }
    if (inner === 47 && code.charCodeAt(i + 1) === 47) {
      i = skipLineComment(code, i)
      continue
    }
    if (inner === 47 && code.charCodeAt(i + 1) === 42) {
      i = skipBlockComment(code, i)
      continue
    }
    if (inner === 123) depth += 1
    else if (inner === 125) depth -= 1
    i += 1
  }
  return i
}

function skipQuotedString(code: string, start: number, quote: number): number {
  let i = start + 1
  while (i < code.length) {
    const ch = code.charCodeAt(i)
    if (ch === 92) {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    i += 1
  }
  return i
}

function skipTemplateLiteral(code: string, start: number): number {
  let i = start + 1
  while (i < code.length) {
    const ch = code.charCodeAt(i)
    if (ch === 92) {
      i += 2
      continue
    }
    if (ch === 96) return i + 1
    if (ch === 36 && code.charCodeAt(i + 1) === 123) {
      i = skipTemplateExpression(code, i + 2)
      continue
    }
    i += 1
  }
  return i
}

function skipStringOrTemplate(code: string, start: number): number {
  const quote = code.charCodeAt(start)
  if (quote === 96) return skipTemplateLiteral(code, start)
  return skipQuotedString(code, start, quote)
}

function advancePastCommentOrString(code: string, i: number): number | null {
  const ch = code.charCodeAt(i)
  if (ch === 47 && code.charCodeAt(i + 1) === 47) return skipLineComment(code, i)
  if (ch === 47 && code.charCodeAt(i + 1) === 42) return skipBlockComment(code, i)
  if (ch === 34 || ch === 39 || ch === 96) return skipStringOrTemplate(code, i)
  return null
}

function matchCallSite(
  code: string,
  localName: string,
  i: number,
): { readonly start: number; readonly openParen: number } | null {
  const ch = code.charCodeAt(i)
  if (!isIdentStart(ch) || !code.startsWith(localName, i)) return null
  const end = i + localName.length
  const prev = i === 0 ? 0 : code.charCodeAt(i - 1)
  if (i !== 0 && isIdentPart(prev)) return null
  if (end < code.length && isIdentPart(code.charCodeAt(end))) return null
  let j = end
  while (
    j < code.length &&
    (code[j] === ' ' || code[j] === '\t' || code[j] === '\n' || code[j] === '\r')
  ) {
    j += 1
  }
  if (code[j] !== '(') return null
  return { start: i, openParen: j }
}

function findCalls(code: string, localName: string): Array<{ start: number; openParen: number }> {
  const sites: Array<{ start: number; openParen: number }> = []
  let i = 0
  while (i < code.length) {
    const skipped = advancePastCommentOrString(code, i)
    if (skipped != null) {
      i = skipped
      continue
    }

    const site = matchCallSite(code, localName, i)
    if (site != null) {
      sites.push(site)
      i = site.openParen + 1
      continue
    }
    i += 1
  }
  return sites
}

export async function transformFontSource(
  code: string,
  id: string,
  projectRoot: string,
  assetsDir: string,
): Promise<FontTransformResult | null> {
  if (!code.includes('@rari/font/')) return null

  const localImport = parseImportBindings(code, LOCAL_ID)
  const googleImport = parseImportBindings(code, GOOGLE_ID)
  if (hasUnsupportedFontImport(code, LOCAL_ID) || hasUnsupportedFontImport(code, GOOGLE_ID)) {
    throw new Error(
      '@rari/font only supports default imports from `@rari/font/local` and named imports from `@rari/font/google` (optionally with `as`). Namespace and side-effect imports are not supported.',
    )
  }
  if (localImport.statements.length === 0 && googleImport.statements.length === 0) return null

  let nextCode = code
  const cssModules: Array<{ id: string; css: string }> = []
  const assets: Array<{ fileName: string; source: Buffer }> = []
  const preloadUrls: string[] = []
  const cssImports = new Set<string>()
  const importerDir = path.dirname(id)
  const cacheDir = path.join(projectRoot, 'node_modules', '.cache', 'rari-fonts')
  const importRanges = [...localImport.statements, ...googleImport.statements].map(range => ({
    start: range.start,
    end: range.end,
  }))

  const shiftImportRanges = (editStart: number, editEnd: number, delta: number) => {
    for (const range of importRanges) {
      if (range.start >= editEnd) {
        range.start += delta
        range.end += delta
      }
    }
  }

  const replaceCall = async (
    localName: string,
    resolvePrepared: (optionsLiteral: Record<string, JsonValue> | null) => Promise<PreparedFont>,
  ) => {
    const fail = (reason: string): never => {
      throw new Error(`@rari/font: failed to transform \`${localName}()\` call: ${reason}`)
    }

    for (const site of findCalls(nextCode, localName).sort((a, b) => b.start - a.start)) {
      const closeParen = findClosingParen(nextCode, site.openParen)
      if (closeParen === -1) fail('unbalanced parentheses')

      const parsed = parseFontCallOptions(nextCode, site.openParen, closeParen, fail)
      const prepared = await resolvePrepared(parsed.optionsLiteral)
      cssModules.push({ id: prepared.cssId, css: prepared.css })
      cssImports.add(prepared.cssId)
      for (const asset of prepared.assets) assets.push(asset)
      for (const url of prepared.preloadUrls) {
        if (!preloadUrls.includes(url)) preloadUrls.push(url)
      }
      const replacement = serializeFont(prepared.font)
      shiftImportRanges(
        site.start,
        parsed.spliceEnd,
        replacement.length - (parsed.spliceEnd - site.start),
      )
      nextCode = nextCode.slice(0, site.start) + replacement + nextCode.slice(parsed.spliceEnd)
    }
  }

  for (const defaultName of localImport.defaultNames) {
    await replaceCall(defaultName, async optionsLiteral => {
      if (optionsLiteral == null) throw new Error('@rari/font/local: options object required')
      const options = asLocalOptions(optionsLiteral)
      const faces = resolveLocalFontFaces(options, importerDir, projectRoot)
      const family = `Rari ${path.basename(faces[0].filePaths[0], path.extname(faces[0].filePaths[0]))}`
      return prepareFaces(
        faces.map(face => Object.assign({}, face, { family })),
        assetsDir,
        family,
      )
    })
  }

  for (const binding of googleImport.names) {
    await replaceCall(binding.local, async optionsLiteral => {
      const options = optionsLiteral != null ? asGoogleOptions(optionsLiteral) : {}
      const family = googleExportNameToFamily(binding.imported)
      const faces = await resolveGoogleFontFaces(family, options, cacheDir)
      return prepareFaces(faces, assetsDir, family)
    })
  }

  const bindingNames = [
    ...localImport.defaultNames,
    ...googleImport.names.map(binding => binding.local),
  ]
  for (const localName of bindingNames) {
    if (findCalls(nextCode, localName).length > 0) {
      throw new Error(
        `@rari/font: failed to transform all \`${localName}()\` calls; leaving imports in place`,
      )
    }
  }

  for (const range of importRanges.sort((a, b) => b.start - a.start)) {
    nextCode = nextCode.slice(0, range.start) + nextCode.slice(range.end)
  }

  const cssImportBlock = [...cssImports].map(cssId => `import ${JSON.stringify(cssId)};`).join('\n')
  if (cssImportBlock !== '') nextCode = insertAfterModulePrologue(nextCode, cssImportBlock)

  if (nextCode === code) return null
  return { code: nextCode, cssModules, assets, preloadUrls }
}

function parseFontCallOptions(
  nextCode: string,
  openParen: number,
  closeParen: number,
  fail: (reason: string) => never,
): { readonly optionsLiteral: Record<string, JsonValue> | null; readonly spliceEnd: number } {
  const inside = nextCode.slice(openParen + 1, closeParen).trim()
  if (inside === '') return { optionsLiteral: null, spliceEnd: closeParen + 1 }
  if (!inside.startsWith('{')) fail('options must be a static object literal')

  const openBrace = nextCode.indexOf('{', openParen)
  const parsed = extractObjectLiteral(nextCode, openBrace)
  if (parsed == null) fail('options must be a static object literal')

  let end = parsed.end
  while (end < nextCode.length && /\s/.test(nextCode[end] ?? '')) end += 1
  if (nextCode[end] !== ')') fail('options must be a static object literal')
  return { optionsLiteral: parsed.value, spliceEnd: end + 1 }
}

function skipWhitespaceAndComments(code: string, start: number): number {
  let i = start
  while (i < code.length) {
    const c = code[i]
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i += 1
      continue
    }
    if (c === '/' && code[i + 1] === '/') {
      i = skipLineComment(code, i)
      continue
    }
    if (c === '/' && code[i + 1] === '*') {
      i = skipBlockComment(code, i)
      continue
    }
    break
  }
  return i
}

function tryConsumeModuleDirective(code: string, start: number): number | null {
  const quote = code[start]
  if (quote !== "'" && quote !== '"') return null
  if (!code.startsWith('use client', start + 1) && !code.startsWith('use server', start + 1))
    return null
  if (code[start + 11] !== quote) return null
  let i = start + 12
  if (code[i] === ';') i += 1
  return skipWhitespaceAndComments(code, i)
}

function insertAfterModulePrologue(code: string, insertion: string): string {
  let i = code.charCodeAt(0) === 0xfeff ? 1 : 0
  let insertAt = 0

  for (;;) {
    i = skipWhitespaceAndComments(code, i)
    const next = tryConsumeModuleDirective(code, i)
    if (next == null) break
    i = next
    insertAt = i
  }

  if (insertAt === 0) return `${insertion}\n${code}`
  return `${code.slice(0, insertAt)}${insertion}\n${code.slice(insertAt)}`
}

function fontHttpContentType(ext: string): string {
  if (ext === '.woff') return 'font/woff'
  if (ext === '.ttf') return 'font/ttf'
  if (ext === '.otf') return 'font/otf'
  return 'font/woff2'
}

function fontFormatFromExt(ext: string): 'woff' | 'truetype' | 'opentype' | 'woff2' {
  if (ext === '.woff') return 'woff'
  if (ext === '.ttf') return 'truetype'
  if (ext === '.otf') return 'opentype'
  return 'woff2'
}

function resolveContainedDiskPath(outDir: string, relative: string): string | null {
  const diskPath = path.resolve(outDir, relative)
  let realOutDir: string
  try {
    realOutDir = fs.realpathSync(outDir)
  } catch {
    realOutDir = path.resolve(outDir)
  }
  let realDiskPath: string
  try {
    realDiskPath = fs.realpathSync(diskPath)
  } catch {
    return null
  }
  const contained = path.relative(realOutDir, realDiskPath)
  if (contained.startsWith('..') || path.isAbsolute(contained)) return null
  try {
    const stat = fs.statSync(realDiskPath)
    if (!stat.isFile() || !FONT_EXT_RE.test(realDiskPath)) return null
  } catch {
    return null
  }
  return realDiskPath
}

function writeFontAssets(
  outDir: string,
  assets: ReadonlyArray<{ readonly fileName: string; readonly source: Buffer }>,
): void {
  for (const asset of assets) {
    const outFile = path.join(outDir, asset.fileName)
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, asset.source)
  }
}

type RolldownExternalFn = (
  id: string,
  importer: string | undefined,
  isResolved: boolean,
) => boolean | null | undefined | void
type RolldownExternal = string | RegExp | RolldownExternalFn

function isExternalMatch(id: string, test: RolldownExternal): boolean {
  if (typeof test === 'function') return Boolean(test(id, undefined, false))
  if (typeof test === 'string') return id === test
  const { lastIndex } = test
  const matched = test.test(id)
  test.lastIndex = lastIndex
  return matched
}

function resolveExistingExternal(
  user: RolldownExternal | readonly RolldownExternal[] | undefined,
  id: string,
  importer: string | undefined,
  isResolved: boolean,
): boolean {
  if (user == null) return false
  if (typeof user === 'function') return Boolean(user(id, importer, isResolved))
  if (typeof user === 'string' || user instanceof RegExp) return isExternalMatch(id, user)
  return user.some(test => {
    if (typeof test === 'function') return Boolean(test(id, importer, isResolved))
    return isExternalMatch(id, test)
  })
}

function silenceEmittedFontCssUrls(
  build: { rolldownOptions?: { external?: RolldownExternal | RolldownExternal[] } },
  emittedPublicUrls: ReadonlySet<string>,
): void {
  build.rolldownOptions ??= {}
  const previous = build.rolldownOptions.external
  build.rolldownOptions.external = (id, importer, isResolved) => {
    if (isTrackedFontPublicUrl(id, emittedPublicUrls)) return true
    return resolveExistingExternal(previous, id, importer, isResolved)
  }
}

/** What the rari Vite plugin provides to the font plugin. */
export interface FontPluginHost {
  /** Adds a tag (font preloads) to the client document head rari builds. */
  readonly addClientHeadExtraTag: (tag: string) => void
}

export function createFontPlugin(host: FontPluginHost): Plugin {
  let projectRoot = process.cwd()
  let assetsDir = 'assets'
  let outDir = path.join(projectRoot, 'dist', 'client')
  const cssModules = new Map<string, string>()
  const pendingAssets = new Map<string, Buffer>()
  const emittedPublicUrls = new Set<string>()

  return {
    name: 'rari:font',
    enforce: 'pre',
    configResolved(config) {
      const paths = resolvePluginPaths(config)
      projectRoot = paths.projectRoot
      assetsDir = paths.assetsDir
      outDir = paths.outDir
      silenceEmittedFontCssUrls(config.build, emittedPublicUrls)
      for (const environment of Object.values(config.environments)) {
        silenceEmittedFontCssUrls(environment.build, emittedPublicUrls)
      }
    },
    resolveId: {
      filter: { id: CSS_ID_FILTER },
      handler(id) {
        if (id.startsWith(CSS_PREFIX)) return id
        return null
      },
    },
    load: {
      filter: { id: CSS_ID_FILTER },
      handler(id) {
        if (!id.startsWith(CSS_PREFIX)) return null
        return cssModules.get(id) ?? null
      },
    },
    transform: {
      filter: { code: '@rari/font/' },
      async handler(code, id) {
        const result = await transformFontSource(code, id, projectRoot, assetsDir)
        if (result == null) return null

        for (const entry of result.cssModules) cssModules.set(entry.id, entry.css)
        for (const asset of result.assets) {
          pendingAssets.set(asset.fileName, asset.source)
          emittedPublicUrls.add(publicFontUrl(asset.fileName))
        }
        for (const url of result.preloadUrls) {
          const format = fontFormatFromExt(path.extname(url).toLowerCase())
          host.addClientHeadExtraTag(
            `<link rel="preload" href="${url}" as="font" type="${fontMimeType(format)}" crossorigin />`,
          )
        }
        return { code: result.code, map: null }
      },
    },
    generateBundle() {
      for (const [fileName, source] of pendingAssets) {
        this.emitFile({ type: 'asset', fileName, source })
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = req.url?.split('?')[0]
        if (urlPath == null || urlPath === '') {
          next()
          return
        }
        let relative: string
        try {
          relative = decodeURIComponent(urlPath.replace(/^\//, ''))
        } catch {
          next()
          return
        }
        const source = pendingAssets.get(relative)
        if (source != null) {
          res.setHeader('Content-Type', fontHttpContentType(path.extname(relative).toLowerCase()))
          res.setHeader('Cache-Control', 'no-cache')
          res.end(source)
          return
        }

        const realDiskPath = resolveContainedDiskPath(outDir, relative)
        if (realDiskPath == null) {
          next()
          return
        }
        res.setHeader('Content-Type', fontHttpContentType(path.extname(realDiskPath).toLowerCase()))
        res.setHeader('Cache-Control', 'no-cache')
        fs.createReadStream(realDiskPath).pipe(res)
      })
    },
  }
}

export function createFontRolldownPlugin(
  projectRoot: string,
  assetsDir = 'assets',
  outDir?: string,
  cssCollector?: string[],
  preloadCollector?: string[],
) {
  const resolvedOutDir =
    outDir != null && outDir !== '' ? outDir : path.join(projectRoot, 'dist', 'client')
  const cssModules = new Map<string, string>()

  return {
    name: 'rari:font-rolldown',
    resolveId(id: string) {
      if (id.startsWith(CSS_PREFIX)) return id
      return null
    },
    load(id: string) {
      if (!id.startsWith(CSS_PREFIX)) return null
      const css = cssModules.get(id)
      if (css == null) return null
      if (cssCollector != null) {
        if (!cssCollector.includes(css)) cssCollector.push(css)
        return { code: 'export {}', moduleType: 'js' as const }
      }
      return { code: css, moduleType: 'css' as const }
    },
    async transform(code: string, id: string) {
      const result = await transformFontSource(code, id, projectRoot, assetsDir)
      if (result == null) return null

      for (const entry of result.cssModules) cssModules.set(entry.id, entry.css)
      writeFontAssets(resolvedOutDir, result.assets)
      if (preloadCollector != null) {
        for (const url of result.preloadUrls) {
          const marker = fontPreloadMarker(url)
          if (!preloadCollector.includes(marker)) preloadCollector.push(marker)
        }
      }
      return { code: result.code, moduleType: 'js' as const }
    },
  }
}
