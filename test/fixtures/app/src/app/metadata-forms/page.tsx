import type { Metadata } from 'rari'

export const metadata: Metadata = {
  title: 'Metadata forms',
  description: 'Every form the Metadata type allows',
  keywords: 'alpha, beta',
  robots: { index: false, follow: true, noarchive: true, nosnippet: true, noimageindex: true },
  viewport: { width: 'device-width', initialScale: 1, maximumScale: 2 },
  openGraph: { title: 'Forms OG', locale: 'en_US' },
  icons: { shortcut: '/favicon-shortcut.ico' },
}

export default function MetadataFormsPage() {
  return <h1>Metadata forms</h1>
}
