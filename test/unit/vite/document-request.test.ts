import {
  isDocumentHtmlRequest,
  isWildcardDocumentRequest,
} from '@rari/vite/server/document-request'
import { describe, expect, it } from 'vite-plus/test'

const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

describe('isDocumentHtmlRequest', () => {
  it('matches browser navigations but not wildcard requests', () => {
    expect(isDocumentHtmlRequest('GET', BROWSER_ACCEPT, '/')).toBe(true)
    expect(isDocumentHtmlRequest('GET', '*/*', '/')).toBe(false)
    expect(isDocumentHtmlRequest('GET', undefined, '/')).toBe(false)
  })
})

describe('isWildcardDocumentRequest', () => {
  it.each([undefined, '', '*/*'])('matches page requests with Accept %j', accept => {
    expect(isWildcardDocumentRequest('GET', accept, '/')).toBe(true)
    expect(isWildcardDocumentRequest('HEAD', accept, '/about')).toBe(true)
  })

  it.each([BROWSER_ACCEPT, 'application/json', 'text/css,*/*;q=0.1', 'text/x-component'])(
    'ignores Accept %j',
    accept => {
      expect(isWildcardDocumentRequest('GET', accept, '/')).toBe(false)
    },
  )

  it('ignores other methods', () => {
    expect(isWildcardDocumentRequest('POST', '*/*', '/')).toBe(false)
  })

  it.each([
    '/@vite/client',
    '/node_modules/react/index.js',
    '/api/users',
    '/_rari/image',
    '/assets/main.js',
    '/vite-server/health',
    '/favicon.ico',
  ])('ignores the non-page path %s', pathname => {
    expect(isWildcardDocumentRequest('GET', '*/*', pathname)).toBe(false)
  })
})
