import type { ReactNode } from 'react'
import { RefreshButton } from './refresh-button'

export default function CacheLifeLayout({ children }: { readonly children: ReactNode }) {
  return (
    <section>
      <nav>
        {['', '/short', '/private', '/reads-cookies', '/visitor-metadata', '/slow-page'].map(
          path => (
            <a key={path} href={`/cache-life${path}`}>
              {path === '' ? 'home' : path.slice(1)}
            </a>
          ),
        )}
        <RefreshButton />
      </nav>
      {children}
    </section>
  )
}
