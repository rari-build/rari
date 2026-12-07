import React from 'ext:rari/react/vendor/react.js'

interface MetadataParams {
  readonly params: Readonly<Record<string, string>>
  readonly searchParams: Readonly<Record<string, string>>
}

interface IconDescriptor {
  readonly url?: string
  readonly rel?: string
  readonly type?: string
  readonly sizes?: string
  readonly color?: string
}

interface OpenGraphImageDescriptor {
  readonly url?: string
  readonly width?: number
  readonly height?: number
  readonly alt?: string
}

type OpenGraphImage = string | OpenGraphImageDescriptor

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function elementChildren(props: Readonly<Record<string, unknown>> | undefined): unknown[] {
  const children = props?.children
  if (children == null) return []
  return Array.isArray(children) ? children : [children]
}

function propsWithoutChildren(props: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { children: _children, ...rest } = props
  return rest
}

function createMeta(attrs: Readonly<Record<string, string>>): unknown {
  return React.createElement('meta', { ...attrs, 'data-rari-meta': '1' })
}

function createLink(attrs: Readonly<Record<string, string>>): unknown {
  return React.createElement('link', { ...attrs, 'data-rari-meta': '1' })
}

function iconDescriptorFromRecord(
  item: Readonly<Record<string, unknown>>,
  defaultRel: string,
): IconDescriptor {
  return {
    url: typeof item.url === 'string' ? item.url : undefined,
    rel: typeof item.rel === 'string' ? item.rel : defaultRel,
    type: typeof item.type === 'string' ? item.type : undefined,
    sizes: typeof item.sizes === 'string' ? item.sizes : undefined,
    color: typeof item.color === 'string' ? item.color : undefined,
  }
}

function iconDescriptors(value: unknown, defaultRel: string): IconDescriptor[] {
  if (value == null) return []
  if (typeof value === 'string') return [{ url: value, rel: defaultRel }]
  if (isRecord(value)) return [iconDescriptorFromRecord(value, defaultRel)]
  if (!Array.isArray(value) || value.length === 0) return []

  const icons: IconDescriptor[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      icons.push({ url: item, rel: defaultRel })
      continue
    }
    if (isRecord(item)) icons.push(iconDescriptorFromRecord(item, defaultRel))
  }
  return icons
}

function ogImageUrl(image: OpenGraphImage): string | undefined {
  if (typeof image === 'string') return image
  return image.url
}

function readOpenGraphImages(value: unknown): OpenGraphImage[] {
  if (!Array.isArray(value)) return []
  const images: OpenGraphImage[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      images.push(item)
      continue
    }
    if (!isRecord(item)) continue
    images.push({
      url: typeof item.url === 'string' ? item.url : undefined,
      width: typeof item.width === 'number' ? item.width : undefined,
      height: typeof item.height === 'number' ? item.height : undefined,
      alt: typeof item.alt === 'string' ? item.alt : undefined,
    })
  }
  return images
}

type MetaPush = (node: unknown) => void

function pushBasicMetadata(metadata: Readonly<Record<string, unknown>>, push: MetaPush): void {
  push(createMeta({ charSet: 'UTF-8' }))

  const viewport =
    typeof metadata.viewport === 'string' && metadata.viewport !== ''
      ? metadata.viewport
      : 'width=device-width, initial-scale=1.0'
  push(createMeta({ name: 'viewport', content: viewport }))

  if (hasNonEmptyString(metadata.title)) {
    push(React.createElement('title', { 'data-rari-meta': '1' }, metadata.title))
  }

  if (hasNonEmptyString(metadata.description)) {
    push(createMeta({ name: 'description', content: metadata.description }))
  }

  if (Array.isArray(metadata.keywords) && metadata.keywords.length > 0) {
    const keywords = metadata.keywords.filter(
      (keyword): keyword is string => typeof keyword === 'string',
    )
    if (keywords.length > 0) {
      push(createMeta({ name: 'keywords', content: keywords.join(', ') }))
    }
  }
}

function pushRobotsMeta(robots: unknown, push: MetaPush): void {
  if (hasNonEmptyString(robots)) {
    push(createMeta({ name: 'robots', content: robots }))
    return
  }
  if (!isRecord(robots)) return
  const parts: string[] = []
  if (robots.index === false) parts.push('noindex')
  else if (robots.index === true) parts.push('index')
  if (robots.follow === false) parts.push('nofollow')
  else if (robots.follow === true) parts.push('follow')
  if (robots.nocache === true) parts.push('nocache')
  if (robots.noarchive === true) parts.push('noarchive')
  if (robots.nosnippet === true) parts.push('nosnippet')
  if (robots.noimageindex === true) parts.push('noimageindex')
  if (parts.length > 0) push(createMeta({ name: 'robots', content: parts.join(', ') }))
}

function pushAlternateLinks(metadata: Readonly<Record<string, unknown>>, push: MetaPush): void {
  const alternates = isRecord(metadata.alternates) ? metadata.alternates : undefined
  const canonical =
    (typeof metadata.canonical === 'string' ? metadata.canonical : undefined) ??
    (typeof alternates?.canonical === 'string' ? alternates.canonical : undefined)
  if (hasNonEmptyString(canonical)) {
    push(createLink({ rel: 'canonical', href: canonical }))
  }

  if (!isRecord(alternates?.types)) return
  for (const [type, href] of Object.entries(alternates.types)) {
    if (hasNonEmptyString(href)) push(createLink({ rel: 'alternate', type, href }))
  }
}

function pushIconDescriptorLinks(
  value: unknown,
  defaultRel: string,
  push: MetaPush,
  includeColor = false,
): void {
  for (const icon of iconDescriptors(value, defaultRel)) {
    if (!hasNonEmptyString(icon.url)) continue
    const attrs: Record<string, string> = { rel: icon.rel ?? defaultRel, href: icon.url }
    if (hasNonEmptyString(icon.type)) attrs.type = icon.type
    if (hasNonEmptyString(icon.sizes)) attrs.sizes = icon.sizes
    if (includeColor && hasNonEmptyString(icon.color)) attrs.color = icon.color
    push(createLink(attrs))
  }
}

function pushIconLinks(icons: Readonly<Record<string, unknown>> | undefined, push: MetaPush): void {
  pushIconDescriptorLinks(icons?.icon, 'icon', push)
  pushIconDescriptorLinks(icons?.shortcut, 'shortcut icon', push)
  pushIconDescriptorLinks(icons?.apple, 'apple-touch-icon', push)
  pushIconDescriptorLinks(icons?.other, 'icon', push, true)
}

function pushOgImageMeta(image: OpenGraphImage, push: MetaPush): void {
  const url = ogImageUrl(image)
  if (hasNonEmptyString(url)) push(createMeta({ property: 'og:image', content: url }))
  if (typeof image === 'string') return
  if (image.width != null)
    push(createMeta({ property: 'og:image:width', content: String(image.width) }))
  if (image.height != null)
    push(createMeta({ property: 'og:image:height', content: String(image.height) }))
  if (hasNonEmptyString(image.alt))
    push(createMeta({ property: 'og:image:alt', content: image.alt }))
}

function pushOpenGraphMeta(og: unknown, push: MetaPush): void {
  if (!isRecord(og)) return
  if (hasNonEmptyString(og.title)) push(createMeta({ property: 'og:title', content: og.title }))
  if (hasNonEmptyString(og.description))
    push(createMeta({ property: 'og:description', content: og.description }))
  if (hasNonEmptyString(og.url)) push(createMeta({ property: 'og:url', content: og.url }))
  if (hasNonEmptyString(og.siteName))
    push(createMeta({ property: 'og:site_name', content: og.siteName }))
  if (hasNonEmptyString(og.type)) push(createMeta({ property: 'og:type', content: og.type }))
  if (hasNonEmptyString(og.locale)) push(createMeta({ property: 'og:locale', content: og.locale }))
  for (const image of readOpenGraphImages(og.images)) pushOgImageMeta(image, push)
}

function pushTwitterMeta(twitter: unknown, push: MetaPush): void {
  if (!isRecord(twitter)) return
  if (hasNonEmptyString(twitter.card))
    push(createMeta({ name: 'twitter:card', content: twitter.card }))
  if (hasNonEmptyString(twitter.site))
    push(createMeta({ name: 'twitter:site', content: twitter.site }))
  if (hasNonEmptyString(twitter.creator))
    push(createMeta({ name: 'twitter:creator', content: twitter.creator }))
  if (hasNonEmptyString(twitter.title))
    push(createMeta({ name: 'twitter:title', content: twitter.title }))
  if (hasNonEmptyString(twitter.description))
    push(createMeta({ name: 'twitter:description', content: twitter.description }))
  if (!Array.isArray(twitter.images)) return
  for (const image of twitter.images) {
    if (hasNonEmptyString(image)) push(createMeta({ name: 'twitter:image', content: image }))
  }
}

function pushThemeColorMeta(themeColor: unknown, push: MetaPush): void {
  if (typeof themeColor === 'string') {
    push(createMeta({ name: 'theme-color', content: themeColor }))
    return
  }
  if (!Array.isArray(themeColor)) return
  for (const entry of themeColor) {
    if (!isRecord(entry) || typeof entry.color !== 'string') continue
    const attrs: Record<string, string> = { name: 'theme-color', content: entry.color }
    if (hasNonEmptyString(entry.media)) attrs.media = entry.media
    push(createMeta(attrs))
  }
}

function pushAppleWebAppMeta(appleWebApp: unknown, push: MetaPush): void {
  if (!isRecord(appleWebApp)) return
  if (appleWebApp.capable === true) {
    push(createMeta({ name: 'apple-mobile-web-app-capable', content: 'yes' }))
  }
  if (hasNonEmptyString(appleWebApp.title)) {
    push(
      createMeta({
        name: 'apple-mobile-web-app-title',
        content: appleWebApp.title,
      }),
    )
  }
  if (hasNonEmptyString(appleWebApp.statusBarStyle)) {
    push(
      createMeta({
        name: 'apple-mobile-web-app-status-bar-style',
        content: appleWebApp.statusBarStyle,
      }),
    )
  }
}

export function buildMetadataHeadElements(metadata: unknown): unknown[] {
  if (!isRecord(metadata)) return []

  const elements: unknown[] = []
  const push: MetaPush = node => {
    if (node != null) elements.push(node)
  }

  pushBasicMetadata(metadata, push)
  pushRobotsMeta(metadata.robots, push)
  pushAlternateLinks(metadata, push)
  pushIconLinks(isRecord(metadata.icons) ? metadata.icons : undefined, push)
  pushOpenGraphMeta(metadata.openGraph, push)
  pushTwitterMeta(metadata.twitter, push)
  pushThemeColorMeta(metadata.themeColor, push)
  pushAppleWebAppMeta(metadata.appleWebApp, push)

  return elements
}

function asDocumentElement(element: unknown): Record<string, unknown> | null {
  if (!isRecord(element)) return null
  if (element.type === 'html' || element.type === 'HTML') return element
  return null
}

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function isHeadScript(child: unknown): child is Record<string, unknown> {
  return isRecord(child) && (child.type === 'script' || child.type === 'SCRIPT')
}

function scriptChildText(children: unknown): string {
  if (typeof children === 'string') return children
  if (typeof children === 'number') return String(children)
  if (!Array.isArray(children)) return ''
  let text = ''
  for (const child of children) {
    if (typeof child === 'string' || typeof child === 'number') text += child
  }
  return text
}

function serializeHeadScript(element: Readonly<Record<string, unknown>>): string {
  const props = isRecord(element.props) ? element.props : {}
  let attrs = ''

  for (const [key, value] of Object.entries(props)) {
    if (key === 'children' || key === 'dangerouslySetInnerHTML') continue
    if (value == null || value === false) continue
    if (value === true) {
      attrs += ` ${key}`
      continue
    }
    if (typeof value === 'string' || typeof value === 'number') {
      attrs += ` ${key}="${escapeAttr(String(value))}"`
    }
  }

  const innerHtml = isRecord(props.dangerouslySetInnerHTML)
    ? props.dangerouslySetInnerHTML.__html
    : undefined
  if (typeof innerHtml === 'string') return `<script${attrs}>${innerHtml}</script>`

  return `<script${attrs}>${scriptChildText(props.children)}</script>`
}

export function hoistBlockingHeadScripts(element: unknown): {
  readonly element: unknown
  readonly html: string
} {
  const documentElement = asDocumentElement(element)
  if (documentElement == null) return { element, html: '' }

  const props = isRecord(documentElement.props) ? documentElement.props : {}
  const children = elementChildren(props)
  const headIndex = children.findIndex(
    child => isRecord(child) && (child.type === 'head' || child.type === 'HEAD'),
  )
  if (headIndex < 0) return { element, html: '' }

  const head = children[headIndex]
  if (!isRecord(head)) return { element, html: '' }

  const headProps = isRecord(head.props) ? head.props : {}
  const headChildren = elementChildren(headProps)
  const kept: unknown[] = []
  const scripts: string[] = []

  for (const child of headChildren) {
    if (isHeadScript(child)) {
      scripts.push(serializeHeadScript(child))
      continue
    }
    kept.push(child)
  }

  if (scripts.length === 0) return { element, html: '' }

  const updatedHead = React.cloneElement(
    head,
    propsWithoutChildren(headProps),
    ...(kept.length > 0 ? kept : [null]),
  )
  const updatedChildren = [...children]
  updatedChildren[headIndex] = updatedHead
  const updatedDocument = React.cloneElement(
    documentElement,
    propsWithoutChildren(props),
    ...updatedChildren,
  )

  return { element: updatedDocument, html: `${scripts.join('\n')}\n` }
}

export function injectMetadataIntoDocument(element: unknown, metadata: unknown): unknown {
  if (!isRecord(metadata) || Object.keys(metadata).length === 0) return element

  const documentElement = asDocumentElement(element)
  if (documentElement == null) return element

  const metaElements = buildMetadataHeadElements(metadata)
  if (metaElements.length === 0) return element

  const props = isRecord(documentElement.props) ? documentElement.props : {}
  const children = elementChildren(props)
  const headIndex = children.findIndex(
    child => isRecord(child) && (child.type === 'head' || child.type === 'HEAD'),
  )

  if (headIndex >= 0) {
    const head = children[headIndex]
    if (!isRecord(head)) return element
    const headProps = isRecord(head.props) ? head.props : {}
    const updatedHeadChildren = [...elementChildren(headProps), ...metaElements]
    const updatedHead = React.cloneElement(
      head,
      propsWithoutChildren(headProps),
      ...updatedHeadChildren,
    )
    const updatedChildren = [...children]
    updatedChildren[headIndex] = updatedHead
    return React.cloneElement(documentElement, propsWithoutChildren(props), ...updatedChildren)
  }

  const head = React.createElement('head', null, ...metaElements)
  return React.cloneElement(documentElement, propsWithoutChildren(props), head, ...children)
}

const rari = (g['~rari'] ??= {})
rari.injectMetadataIntoDocument = injectMetadataIntoDocument
rari.buildMetadataHeadElements = buildMetadataHeadElements
rari.hoistBlockingHeadScripts = hoistBlockingHeadScripts

export type { MetadataParams }
