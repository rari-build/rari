import type { LayoutProps, Metadata } from 'rari'
import { renderTrace } from '../lib/render-trace'
import { SiteNav } from './site-nav'
import './globals.css'

const LARGE_ICON_PATHS = ['M0 0', 'M1 0', 'M2 0', 'M3 0', 'M4 0'].map(start =>
  start.concat('h1v1h-1z'.repeat(110)),
)

export default function Layout({ children }: LayoutProps) {
  renderTrace().add('root-layout')

  return (
    <html lang="en">
      <head />
      <body className="min-h-screen bg-gray-50">
        <div className="min-h-screen bg-gray-50">
          <SiteNav />
          <svg width="0" height="0" aria-hidden="true" data-testid="large-icon">
            {LARGE_ICON_PATHS.map(path => (
              <path key={path} d={path} />
            ))}
          </svg>
          <main className="max-w-7xl mx-auto px-6 py-8">{children}</main>
        </div>
      </body>
    </html>
  )
}

export const metadata: Metadata = {
  title: 'Test App',
  description: 'rari test fixture app',
}
