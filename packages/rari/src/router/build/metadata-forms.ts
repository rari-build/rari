import type { RouteMetadata } from './types'

export const METADATA_FORMS = {
  titleString: { title: 'Page' },
  titleObject: { title: { default: 'Site', template: '%s | Site', absolute: 'Absolute' } },
  description: { description: 'A page' },
  keywordsString: { keywords: 'alpha, beta' },
  keywordsList: { keywords: ['alpha', 'beta'] },
  openGraphImageUrls: {
    openGraph: {
      title: 'OG title',
      description: 'OG description',
      url: 'https://example.com/page',
      siteName: 'Example',
      locale: 'en_US',
      type: 'website',
      images: ['https://example.com/og.png'],
    },
  },
  openGraphImageObjects: {
    openGraph: {
      images: [{ url: 'https://example.com/og.png', width: 1200, height: 630, alt: 'OG' }],
    },
  },
  twitterImageUrls: {
    twitter: {
      card: 'summary_large_image',
      title: 'Tw title',
      description: 'Tw description',
      site: '@example',
      creator: '@author',
      images: ['https://example.com/tw.png'],
    },
  },
  twitterImageObjects: {
    twitter: { images: [{ url: 'https://example.com/tw.png', alt: 'Tw' }] },
  },
  robotsString: { robots: 'noindex, nofollow' },
  robotsObject: {
    robots: {
      index: false,
      follow: true,
      noarchive: true,
      nosnippet: true,
      noimageindex: true,
      nocache: true,
    },
  },
  iconsStrings: { icons: { icon: '/icon.png', shortcut: '/favicon.ico', apple: '/apple.png' } },
  iconsObjects: {
    icons: {
      icon: { url: '/icon.png', type: 'image/png', sizes: '32x32', rel: 'icon' },
      apple: { url: '/apple.png', sizes: '180x180' },
      other: { url: '/mask.svg', rel: 'mask-icon' },
    },
  },
  iconsLists: {
    icons: {
      icon: [{ url: '/icon-16.png', sizes: '16x16' }],
      apple: [{ url: '/apple.png' }],
      other: [{ url: '/mask.svg', rel: 'mask-icon' }],
    },
  },
  manifest: { manifest: '/manifest.webmanifest' },
  themeColorString: { themeColor: '#ffffff' },
  themeColorList: { themeColor: [{ media: '(prefers-color-scheme: dark)', color: '#000000' }] },
  viewportString: { viewport: 'width=device-width, initial-scale=1' },
  viewportObject: {
    viewport: { width: 'device-width', initialScale: 1, maximumScale: 2, userScalable: false },
  },
  appleWebApp: { appleWebApp: { capable: true, title: 'App', statusBarStyle: 'black' } },
  canonical: { canonical: 'https://example.com/page' },
  alternates: {
    alternates: {
      canonical: 'https://example.com/page',
      languages: { 'en-US': 'https://example.com/en' },
      types: { 'application/rss+xml': 'https://example.com/feed.xml' },
    },
  },
} satisfies Record<string, RouteMetadata>
