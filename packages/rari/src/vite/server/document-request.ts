const DOCUMENT_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|ts|tsx|jsx|css|map|json|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|txt|xml|html|wasm)$/i

function isLikelyStaticAssetPath(pathname: string): boolean {
  const basename = pathname.slice(pathname.lastIndexOf('/') + 1)
  return DOCUMENT_ASSET_EXT_RE.test(basename)
}

export function isReservedRoutePrefix(pathname: string, segment: string): boolean {
  return pathname === segment || pathname.startsWith(`${segment}/`)
}

function isDocumentPath(method: string, pathname: string): boolean {
  return (
    (method === 'GET' || method === 'HEAD') &&
    !pathname.startsWith('/@') &&
    !isReservedRoutePrefix(pathname, '/node_modules') &&
    !isReservedRoutePrefix(pathname, '/api') &&
    !isReservedRoutePrefix(pathname, '/_rari') &&
    !isReservedRoutePrefix(pathname, '/assets') &&
    !isReservedRoutePrefix(pathname, '/vite-server') &&
    !isLikelyStaticAssetPath(pathname)
  )
}

export function isDocumentHtmlRequest(
  method: string,
  acceptHeader: string | undefined,
  pathname: string,
): boolean {
  return (acceptHeader?.includes('text/html') ?? false) && isDocumentPath(method, pathname)
}

export function isWildcardDocumentRequest(
  method: string,
  acceptHeader: string | undefined,
  pathname: string,
): boolean {
  const accept = acceptHeader?.trim() ?? ''
  return (
    (accept === '' || accept === '*/*') &&
    !isReservedRoutePrefix(pathname, '/src') &&
    isDocumentPath(method, pathname)
  )
}
