import type { ReactNode } from 'react'

export default function CacheLifeLayout({ children }: { readonly children: ReactNode }) {
  return (
    <section>
      <nav>
        {['', '/short', '/private', '/reads-cookies'].map(path => (
          <a key={path} href={`/cache-life${path}`}>
            {path === '' ? 'home' : path.slice(1)}
          </a>
        ))}
      </nav>
      {children}
    </section>
  )
}
