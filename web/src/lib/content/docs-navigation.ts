export interface NavItem {
  readonly label: string
  readonly href?: string
  readonly items?: readonly NavItem[]
  readonly collapsible?: boolean
}

export const docsNavigation: NavItem[] = [
  {
    label: 'Getting Started',
    href: '/docs/getting-started',
    collapsible: true,
    items: [
      { label: 'Routing', href: '/docs/getting-started/routing' },
      { label: 'Database', href: '/docs/getting-started/database' },
      { label: 'Links and Navigation', href: '/docs/getting-started/links' },
      { label: 'Metadata', href: '/docs/getting-started/metadata' },
      { label: 'Caching', href: '/docs/getting-started/caching' },
      { label: 'Fonts', href: '/docs/getting-started/fonts' },
      { label: 'Deploying', href: '/docs/getting-started/deploying' },
    ],
  },
  {
    label: 'API Reference',
    href: '/docs/api-reference',
    items: [
      {
        label: 'Components',
        href: '/docs/api-reference/components',
        items: [
          { label: 'Image', href: '/docs/api-reference/components/image' },
          { label: 'ImageResponse', href: '/docs/api-reference/components/image-response' },
        ],
      },
      {
        label: 'Functions',
        href: '/docs/api-reference/functions',
        items: [{ label: 'fetch', href: '/docs/api-reference/functions/fetch' }],
      },
    ],
  },
]

export function getBlogPostBreadcrumbs(title: string): Array<{ label: string; href?: string }> {
  return [{ label: 'Blog', href: '/blog' }, { label: title }]
}

export function getBreadcrumbs(path: string): Array<{ label: string; href?: string }> {
  const breadcrumbs: Array<{ label: string; href?: string }> = [
    { label: 'Docs', href: '/docs/getting-started' },
  ]

  function pushCrumb(crumb: Readonly<{ label: string; href?: string }>) {
    if (
      crumb.href != null &&
      crumb.href !== '' &&
      breadcrumbs.some(existing => existing.href === crumb.href)
    )
      return

    breadcrumbs.push(crumb)
  }

  function findPath(
    items: readonly NavItem[],
    currentPath: ReadonlyArray<{ readonly label: string; readonly href?: string }>,
  ): boolean {
    for (const item of items) {
      const newPath = [...currentPath, { label: item.label, href: item.href }]

      if (item.href === path) {
        for (const crumb of currentPath.slice(1)) pushCrumb(crumb)

        pushCrumb({ label: item.label })
        return true
      }

      if (item.items && findPath(item.items, newPath)) return true
    }

    return false
  }

  findPath(docsNavigation, [{ label: 'Docs', href: '/docs/getting-started' }])
  return breadcrumbs
}
