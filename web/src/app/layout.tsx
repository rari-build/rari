import type { LayoutProps, Metadata } from 'rari'
import type { CSSProperties } from 'react'
import { Suspense } from 'react'
import Footer from '@/components/layout/Footer'
import Sidebar from '@/components/layout/Sidebar'
import { getLatestRariVersion } from '@/lib/github'
import { siteUrl } from '@/lib/site'
import { Providers } from '@/providers'
import { ThemeInitScript } from '@/providers/ThemeInitScript'
import './globals.css'

async function SidebarVersion() {
  return <>v{await getLatestRariVersion()}</>
}

export default function Layout({ children, pathname }: LayoutProps) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <ThemeInitScript />
      </head>
      <body className="min-h-screen bg-canvas text-fg-body">
        <Providers pathname={pathname}>
          <div
            className="min-h-screen bg-chrome text-fg-body font-sans overflow-x-hidden"
            style={
              { '--sidebar-width': 'calc(8rem)' } as CSSProperties & { '--sidebar-width': string }
            }
          >
            <div className="flex min-h-screen">
              <Sidebar
                version={
                  <Suspense fallback={null}>
                    <SidebarVersion />
                  </Suspense>
                }
              />
              <div className="flex-1 flex flex-col min-h-screen min-w-0 gap-0.5 md:pl-0.5 md:pr-0.5">
                <main className="flex-1 min-w-0 bg-canvas rounded-b-md overflow-hidden">
                  {children}
                </main>
                <Suspense fallback={null}>
                  <Footer />
                </Suspense>
              </div>
            </div>
          </div>
        </Providers>
      </body>
    </html>
  )
}

export const metadata: Metadata = {
  title: 'Runtime Accelerated Rendering Infrastructure (rari)',
  description:
    'rari is a React framework. You write React Server Components in TypeScript, and rari runs them on a Rust + V8 runtime instead of Node.',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#e8ecf1' },
    { media: '(prefers-color-scheme: dark)', color: '#0d1117' },
  ],
  appleWebApp: {
    title: 'rari | Runtime Accelerated Rendering Infrastructure',
    statusBarStyle: 'default',
    capable: true,
  },
  openGraph: {
    title: 'Runtime Accelerated Rendering Infrastructure (rari)',
    description:
      'A React framework. You write React Server Components in TypeScript, and rari runs them on a Rust + V8 runtime instead of Node.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
  },
  alternates: {
    types: {
      'application/rss+xml': `${siteUrl}/feed.xml`,
    },
  },
}
