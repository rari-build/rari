interface LinkClick {
  readonly from: string
  readonly navigationId: number
  readonly headers?: Readonly<Record<string, string>>
}

interface RouterTree extends ReadonlyArray<string | { readonly children?: RouterTree }> {}

function routerTree(pathname: string): RouterTree {
  const segments = pathname.split('/').filter(Boolean)
  const leaf = segments.reduceRight<RouterTree>(
    (children, segment) => [segment, { children }],
    ['', {}],
  )
  return ['', { children: leaf }]
}

export function linkClickHeaders({
  from,
  navigationId,
  headers,
}: LinkClick): Record<string, string> {
  return {
    'accept': 'text/x-component',
    'rari-navigation-id': String(navigationId),
    'rari-router-state': JSON.stringify({ pathname: from, search: '', tree: routerTree(from) }),
    ...headers,
  }
}
