// oxlint-disable typescript/prefer-readonly-parameter-types
import type { ReactElement, ReactNode } from 'react'
import type { SegmentPath } from './router-state'
import { cloneElement, createElement, isValidElement } from 'react'
import {
  childList,
  elementChildren,
  isDocumentRoot,
  isErrorBoundaryWrapper,
  isLayoutReuseMarker,
  LAYOUT_PATH_PROP,
  layoutPathOf,
  propsWithoutChildren,
  unwrapFulfilledFlightNode,
} from './react-helpers'
import { buildFlightRouterState, segmentPathFromPathname } from './router-state'

export type { SegmentPath } from './router-state'
export { segmentPathFromPathname } from './router-state'

export const LAYOUT_SLOT_ELEMENT = 'rari-layout-slot' as const

interface CacheNode {
  rsc: ReactNode | null
  data: Map<string, ReactNode>
  layoutPaths: Map<string, string>
  slots: Map<string, CacheNode> | null
}

export type RouteRevalidation =
  | { readonly kind: 'all' }
  | { readonly kind: 'route'; readonly pathname: string; readonly search: string }

type CacheListener = () => void

interface DocumentSnapshot {
  readonly shell: ReactElement | null
  readonly routeKey: string
  readonly ok: boolean
}

function createCacheNode(): CacheNode {
  return { rsc: null, data: new Map(), layoutPaths: new Map(), slots: null }
}

function copyCacheNode(node: CacheNode): CacheNode {
  return {
    rsc: node.rsc,
    data: new Map(node.data),
    layoutPaths: new Map(node.layoutPaths),
    slots:
      node.slots == null
        ? null
        : new Map([...node.slots].map(([segment, child]) => [segment, copyCacheNode(child)])),
  }
}

interface PendingRevalidation {
  readonly revalidation: RouteRevalidation
  readonly mark: number
}

export interface FlightRouteCacheSnapshot {
  readonly shell: ReactElement | null
  readonly root: CacheNode
  readonly pendingRevalidations: readonly PendingRevalidation[]
  readonly revalidationMark: number
}

function ensureChildSlot(parent: CacheNode, segment: string): CacheNode {
  parent.slots ??= new Map()
  let child = parent.slots.get(segment)
  if (child == null) {
    child = createCacheNode()
    parent.slots.set(segment, child)
  }
  return child
}

function getNodeAtSegmentPath(root: CacheNode, segmentPath: SegmentPath): CacheNode {
  let current = root
  for (const segment of segmentPath) {
    current = ensureChildSlot(current, segment)
  }
  return current
}

function findNodeAtSegmentPath(root: CacheNode, segmentPath: SegmentPath): CacheNode | null {
  let current = root
  for (const segment of segmentPath) {
    const next = current.slots?.get(segment)
    if (next == null) return null
    current = next
  }
  return current
}

function evictSegmentPath(root: CacheNode, segmentPath: SegmentPath): void {
  if (segmentPath.length === 0) {
    root.rsc = null
    root.data.clear()
    root.layoutPaths.clear()
    root.slots = null
    return
  }

  let parent = root
  for (let index = 0; index < segmentPath.length - 1; index += 1) {
    const segment = segmentPath[index]
    const next = parent.slots?.get(segment)
    if (next == null) return
    parent = next
  }

  const leaf = segmentPath[segmentPath.length - 1]
  if (parent.slots == null || !parent.slots.has(leaf)) return
  parent.slots.delete(leaf)
  if (parent.slots.size === 0) parent.slots = null
}

export function segmentPathFromLayoutPath(layoutPath: string): SegmentPath {
  if (layoutPath === '/' || layoutPath === '') return []
  return layoutPath.replace(/^\//, '').split('/').filter(Boolean)
}

function cloneWithChildren(node: ReactElement, nextKids: ReactNode): ReactElement {
  const list = childList(nextKids)
  // oxlint-disable-next-line react/no-clone-element
  return cloneElement(
    node,
    propsWithoutChildren(node.props),
    ...(list.length === 0 ? [null] : list),
  )
}

export function isLayoutSlot(element: ReactElement): boolean {
  return element.type === LAYOUT_SLOT_ELEMENT
}

export function containsLayoutSlot(node: ReactNode): boolean {
  if (Array.isArray(node)) {
    for (const child of childList(node)) {
      if (containsLayoutSlot(child)) return true
    }
    return false
  }
  if (!isValidElement(node)) return false
  if (isLayoutSlot(node)) return true
  return containsLayoutSlot(elementChildren(node))
}

function layoutSlot(path: string): ReactElement {
  return createElement(LAYOUT_SLOT_ELEMENT, {
    [LAYOUT_PATH_PROP]: path,
    style: { display: 'contents' },
  })
}

function isChildLayoutPath(parent: string, child: string): boolean {
  if (parent === '/') return child !== '/'
  return child.startsWith(`${parent}/`)
}

function isRouteGroupSegment(segment: string): boolean {
  return segment.startsWith('(') && segment.endsWith(')')
}

function layoutPathMatchesPathname(layoutPath: string, pathname: string): boolean {
  const segments = segmentPathFromPathname(pathname)
  const layoutSegments = segmentPathFromLayoutPath(layoutPath).filter(
    segment => !isRouteGroupSegment(segment),
  )
  for (const [index, layoutSegment] of layoutSegments.entries()) {
    if (layoutSegment.startsWith('[[...')) return true
    if (index >= segments.length) return false
    if (layoutSegment.startsWith('[...')) return true
    const isDynamic = layoutSegment.startsWith('[') && layoutSegment.endsWith(']')
    if (!isDynamic && layoutSegment !== segments[index]) return false
  }
  return true
}

function collectLayoutPaths(node: ReactNode, out: string[]): void {
  const element = unwrapFulfilledFlightNode(node)
  if (Array.isArray(element)) {
    for (const child of childList(element)) collectLayoutPaths(child, out)
    return
  }
  if (!isValidElement(element)) return

  const path = layoutPathOf(element)
  if (path != null && !out.includes(path)) out.push(path)

  for (const child of childList(elementChildren(element))) {
    collectLayoutPaths(child, out)
  }
}

function walkChildList(
  node: ReactNode,
  children: readonly ReactNode[],
  walk: (child: ReactNode) => ReactNode,
): ReactNode {
  const next = children.map(walk)
  return next.every((child, index) => Object.is(child, children[index])) ? node : next
}

function hollowNestedStamps(
  children: ReactNode,
  parentPath: string,
): { chrome: ReactNode; nested: { path: string; content: ReactNode }[] } {
  const nested: { path: string; content: ReactNode }[] = []

  function walk(node: ReactNode): ReactNode {
    if (node == null || node === false || node === true) return node
    const element = unwrapFulfilledFlightNode(node)
    if (Array.isArray(element)) return walkChildList(node, childList(element), walk)
    if (!isValidElement(element)) return node

    const path = layoutPathOf(element)
    if (
      path != null &&
      path !== parentPath &&
      isChildLayoutPath(parentPath, path) &&
      !isLayoutSlot(element)
    ) {
      nested.push({ path, content: elementChildren(element) })
      return cloneWithChildren(element, layoutSlot(path))
    }

    const kids = elementChildren(element)
    if (kids == null) return node
    const nextKids = walk(kids)
    if (Object.is(nextKids, kids)) return node
    return cloneWithChildren(element, nextKids)
  }

  return { chrome: walk(children), nested }
}

function findStampOrSlot(root: ReactElement, layoutPath: string): ReactElement | null {
  if (layoutPathOf(root) === layoutPath) return root

  return findStampOrSlotInNode(elementChildren(root), layoutPath)
}

function findStampOrSlotInNode(node: ReactNode, layoutPath: string): ReactElement | null {
  const element = unwrapFulfilledFlightNode(node)
  if (Array.isArray(element)) {
    for (const child of childList(element)) {
      const found = findStampOrSlotInNode(child, layoutPath)
      if (found != null) return found
    }
    return null
  }
  return isValidElement(element) ? findStampOrSlot(element, layoutPath) : null
}

function hasLayoutSlot(node: ReactNode, layoutPath: string): boolean {
  const found = findStampOrSlotInNode(node, layoutPath)
  if (found == null) return false
  if (isLayoutSlot(found)) return true
  const content = elementChildren(found)
  return isValidElement(content) && isLayoutSlot(content)
}

function layoutPathFromSegments(segments: SegmentPath): string {
  return segments.length === 0 ? '/' : `/${segments.join('/')}`
}

function nodeIsEmpty(node: CacheNode): boolean {
  return node.rsc == null && node.data.size === 0 && (node.slots == null || node.slots.size === 0)
}

function splitDocumentStamps(document: ReactElement): {
  shell: ReactElement
  entries: { path: string; content: ReactNode }[]
} {
  const entries: { path: string; content: ReactNode }[] = []

  function walk(node: ReactNode): ReactNode {
    if (node == null || node === false || node === true) return node
    const element = unwrapFulfilledFlightNode(node)
    if (Array.isArray(element)) return walkChildList(node, childList(element), walk)
    if (!isValidElement(element)) return node

    const path = layoutPathOf(element)
    if (path != null && !isLayoutSlot(element) && !isLayoutReuseMarker(element)) {
      entries.push({ path, content: elementChildren(element) })
      return cloneWithChildren(element, layoutSlot(path))
    }

    const kids = elementChildren(element)
    if (kids == null) return node
    const nextKids = walk(kids)
    if (Object.is(nextKids, kids)) return node
    return cloneWithChildren(element, nextKids)
  }

  const shell = walk(document)
  if (!isValidElement(shell)) {
    return { shell: document, entries }
  }
  return { shell, entries }
}

interface ReusedErrorBoundary {
  readonly layoutPath: string
  readonly element: ReactElement
}

function errorBoundaryAroundReuseMarker(node: ReactNode): ReactElement | null {
  if (!isValidElement(node) || !isErrorBoundaryWrapper(node)) return null
  const child = elementChildren(node)
  return isValidElement(child) && isLayoutReuseMarker(child) ? node : null
}

function unwrapReuseMarkers(refresh: ReactElement): {
  targetPath: string | null
  content: ReactNode
  errorBoundary: ReusedErrorBoundary | null
} {
  let content: ReactNode = refresh
  let targetPath: string | null = null
  let errorBoundary: ReusedErrorBoundary | null = null

  while (isValidElement(content) && isLayoutReuseMarker(content)) {
    const path = layoutPathOf(content)
    if (path == null) return { targetPath: null, content: refresh, errorBoundary: null }
    targetPath = path
    content = elementChildren(content)

    const element = errorBoundaryAroundReuseMarker(content)
    if (element != null) {
      errorBoundary = { layoutPath: path, element }
      content = elementChildren(element)
    }
  }

  return { targetPath, content, errorBoundary }
}

class FlightRouteCache {
  private shell: ReactElement | null = null
  private root = createCacheNode()
  private version = 0
  private readonly listeners = new Set<CacheListener>()
  private documentSnapshot: DocumentSnapshot | null = null
  private pendingRevalidations: PendingRevalidation[] = []
  private revalidationMark = 0

  subscribe = (listener: CacheListener): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getVersion = (): number => this.version

  private bump(): void {
    this.version += 1
    for (const listener of this.listeners) listener()
  }

  notify(): void {
    this.documentSnapshot = null
    this.bump()
  }

  snapshot(): FlightRouteCacheSnapshot {
    return {
      shell: this.shell,
      root: copyCacheNode(this.root),
      pendingRevalidations: [...this.pendingRevalidations],
      revalidationMark: this.revalidationMark,
    }
  }

  restore({ shell, root, pendingRevalidations, revalidationMark }: FlightRouteCacheSnapshot): void {
    const changedSinceSnapshot = this.revalidationMark > revalidationMark
    this.shell = shell
    this.root = root
    this.pendingRevalidations = [
      ...new Set([...pendingRevalidations, ...this.pendingRevalidations]),
    ]
    if (changedSinceSnapshot) this.markRevalidated({ kind: 'all' })
    this.notify()
  }

  getShell(): ReactElement | null {
    return this.shell
  }

  getDocumentSnapshot = (): DocumentSnapshot => {
    const { pathname, search } = currentRouteLocation()
    const routeKey = `${pathname}${search}`
    const ok = this.hasRoute(pathname, search)
    if (
      this.documentSnapshot != null &&
      this.documentSnapshot.shell === this.shell &&
      this.documentSnapshot.routeKey === routeKey &&
      this.documentSnapshot.ok === ok
    ) {
      return this.documentSnapshot
    }
    this.documentSnapshot = { shell: this.shell, routeKey, ok }
    return this.documentSnapshot
  }

  hasRoute(pathname: string, search: string): boolean {
    return (
      findNodeAtSegmentPath(this.root, segmentPathFromPathname(pathname))?.data.has(search) === true
    )
  }

  readChrome(layoutPath: string): ReactNode | null {
    const node = findNodeAtSegmentPath(this.root, segmentPathFromLayoutPath(layoutPath))
    return node?.rsc ?? null
  }

  readLeaf(pathname: string, search: string): ReactNode | null {
    const leaf = findNodeAtSegmentPath(this.root, segmentPathFromPathname(pathname))
    if (leaf == null || !leaf.data.has(search)) return null
    return leaf.data.get(search) ?? null
  }

  readSegmentSnapshot(
    layoutPath: string,
    location?: { readonly pathname: string; readonly search: string },
  ): ReactNode | null {
    const { pathname, search } = location ?? currentRouteLocation()
    if (this.isDeepestLayout(layoutPath, pathname, search)) {
      return this.readLeaf(pathname, search)
    }
    return this.readChrome(layoutPath)
  }

  isDeepestLayout(layoutPath: string, pathname: string, search = ''): boolean {
    const chrome = this.readChrome(layoutPath)
    if (chrome == null) return true

    const paths: string[] = []
    collectLayoutPaths(chrome, paths)
    const nestedPaths = paths.filter(path => isChildLayoutPath(layoutPath, path))
    if (nestedPaths.length === 0) return true

    const leaf = findNodeAtSegmentPath(this.root, segmentPathFromPathname(pathname))
    const leafLayoutPath = leaf?.layoutPaths.get(search)
    if (leafLayoutPath != null) return leafLayoutPath === layoutPath
    return !nestedPaths.some(path => layoutPathMatchesPathname(path, pathname))
  }

  ingest(document: ReactElement, pathname: string, search: string): boolean {
    if (!isDocumentRoot(document)) return false
    if (containsLayoutSlot(document)) return false

    const { shell, entries } = splitDocumentStamps(document)
    this.shell = shell

    if (entries.length === 0) {
      const leaf = getNodeAtSegmentPath(this.root, segmentPathFromPathname(pathname))
      leaf.data.set(search, document)
      this.bump()
      return true
    }

    for (const entry of entries) {
      this.writeStampContent(entry.path, entry.content, pathname, search)
    }
    this.bump()
    return true
  }

  ingestSegment(refresh: ReactNode, pathname: string, search: string): boolean {
    if (this.shell == null || !isValidElement(refresh)) return false

    const { targetPath, content, errorBoundary } = unwrapReuseMarkers(refresh)

    if (targetPath == null) {
      if (!isValidElement(content) || layoutPathOf(content) == null) return false
      if (!this.ingestStampTree(content, pathname, search)) return false
      this.bump()
      return true
    }

    if (!this.isAddressableLayoutPath(targetPath)) return false
    if (errorBoundary != null) this.replaceErrorBoundary(errorBoundary)
    this.writeStampContent(targetPath, content, pathname, search)
    this.bump()
    return true
  }

  settleLayouts(pathname: string, search: string): void {
    this.settleShell(pathname, search)
    this.settleNestedLayouts(pathname, search, '/')
  }

  private settleShell(pathname: string, search: string): void {
    if (this.shell == null) return
    const { shell, entries } = splitDocumentStamps(this.shell)
    if (entries.every(({ content }) => isValidElement(content) && isLayoutSlot(content))) return

    this.shell = shell
    for (const { path, content } of entries) {
      this.writeStampContent(path, content, pathname, search)
    }
  }

  private settleNestedLayouts(pathname: string, search: string, layoutPath: string): void {
    const chrome = this.readChrome(layoutPath)
    if (chrome == null) return

    const { nested } = hollowNestedStamps(chrome, layoutPath)
    if (nested.some(({ content }) => !isValidElement(content) || !isLayoutSlot(content))) {
      this.writeStampContent(layoutPath, chrome, pathname, search)
    }
    for (const { path } of nested) {
      if (layoutPathMatchesPathname(path, pathname))
        this.settleNestedLayouts(pathname, search, path)
    }
  }

  private replaceErrorBoundary({ layoutPath, element }: ReusedErrorBoundary): void {
    const node = findNodeAtSegmentPath(this.root, segmentPathFromLayoutPath(layoutPath))
    const current = node?.rsc
    if (node == null || !isValidElement(current) || !isErrorBoundaryWrapper(current)) return
    node.rsc = cloneWithChildren(element, elementChildren(current))
  }

  private ingestStampTree(content: ReactElement, pathname: string, search: string): boolean {
    const paths: string[] = []
    collectLayoutPaths(content, paths)
    if (paths.length === 0) return false

    for (const path of paths) {
      const stamp = findStampOrSlot(content, path)
      if (stamp == null || isLayoutSlot(stamp)) continue
      this.writeStampContent(path, elementChildren(stamp), pathname, search)
    }
    return true
  }

  private isAddressableLayoutPath(layoutPath: string): boolean {
    if (hasLayoutSlot(this.shell, layoutPath)) return true

    const segments = segmentPathFromLayoutPath(layoutPath)
    for (let length = 0; length < segments.length; length += 1) {
      const ancestor = layoutPathFromSegments(segments.slice(0, length))
      if (hasLayoutSlot(this.readChrome(ancestor), layoutPath)) return true
    }
    return false
  }

  private writeStampContent(
    layoutPath: string,
    content: ReactNode,
    pathname: string,
    search: string,
  ): void {
    if (isValidElement(content) && isLayoutSlot(content)) return

    const { chrome, nested } = hollowNestedStamps(content, layoutPath === '' ? '/' : layoutPath)
    if (isValidElement(chrome) && isLayoutSlot(chrome) && nested.length === 0) return

    const node = getNodeAtSegmentPath(this.root, segmentPathFromLayoutPath(layoutPath))
    node.rsc = chrome

    if (nested.length === 0) {
      const leaf = getNodeAtSegmentPath(this.root, segmentPathFromPathname(pathname))
      leaf.data.set(search, content)
      leaf.layoutPaths.set(search, layoutPath === '' ? '/' : layoutPath)
      return
    }

    for (const child of nested) {
      this.writeStampContent(child.path, child.content, pathname, search)
    }
  }

  markRevalidated(revalidation: RouteRevalidation): void {
    this.revalidationMark += 1
    this.pendingRevalidations.push({ revalidation, mark: this.revalidationMark })
  }

  /** Stops responses that were requested earlier from being reused. */
  forgetReusableResponses(): void {
    this.revalidationMark += 1
  }

  currentRevalidationMark(): number {
    return this.revalidationMark
  }

  hasPendingRevalidation(): boolean {
    return this.pendingRevalidations.length > 0
  }

  applyPendingRevalidation(): void {
    const pending = this.pendingRevalidations
    this.pendingRevalidations = []
    for (const { revalidation } of pending) {
      if (revalidation.kind === 'all') this.clear()
      else this.invalidate(revalidation.pathname, revalidation.search)
    }
  }

  discardRevalidationsCoveredBy(requestMark: number): void {
    this.pendingRevalidations = this.pendingRevalidations.filter(
      pending => pending.mark > requestMark,
    )
  }

  getElement(pathname: string, search: string): ReactNode | undefined {
    if (!this.hasRoute(pathname, search)) return undefined
    return this.shell ?? undefined
  }

  set(pathname: string, search: string, element: ReactNode): void {
    if (!isDocumentRoot(element)) return
    this.ingest(element, pathname, search)
  }

  invalidate(pathname: string, search: string): void {
    const segmentPath = segmentPathFromPathname(pathname)
    if (segmentPath.length === 0) {
      this.shell = null
      this.root = createCacheNode()
      this.bump()
      return
    }

    const node = findNodeAtSegmentPath(this.root, segmentPath)
    if (node == null) return
    node.data.delete(search)
    node.layoutPaths.delete(search)
    node.rsc = null
    node.slots = null
    if (nodeIsEmpty(node)) evictSegmentPath(this.root, segmentPath)
    this.bump()
  }

  evictLeaf(pathname: string, search: string): void {
    const segmentPath = segmentPathFromPathname(pathname)
    const node = findNodeAtSegmentPath(this.root, segmentPath)
    if (node == null) return
    node.data.delete(search)
    node.layoutPaths.delete(search)
    if (nodeIsEmpty(node)) evictSegmentPath(this.root, segmentPath)
    this.bump()
  }

  clear(): void {
    this.shell = null
    this.root = createCacheNode()
    this.documentSnapshot = null
    this.pendingRevalidations = []
    this.bump()
  }
}

export const flightRouteCache = new FlightRouteCache()

export function currentRouteLocation(): { pathname: string; search: string } {
  if (typeof window === 'undefined') return { pathname: '/', search: '' }

  return {
    pathname: window.location.pathname,
    search: window.location.search,
  }
}

export function serializeRouterState(): string {
  const { pathname, search } = currentRouteLocation()
  return JSON.stringify({
    pathname,
    search,
    tree: buildFlightRouterState(pathname),
  })
}

export function navigationRouterState(): string | null {
  return flightRouteCache.hasPendingRevalidation() ? null : serializeRouterState()
}
