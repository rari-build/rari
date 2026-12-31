import { getBlogPostBreadcrumbs, getBreadcrumbs } from '@/lib/content/docs-navigation'
import ChevronRight from '../icons/ChevronRight'

interface BreadcrumbsProps {
  readonly pathname: string
  readonly postTitle?: string
}

export default function Breadcrumbs({ pathname, postTitle }: BreadcrumbsProps) {
  const breadcrumbs =
    postTitle == null ? getBreadcrumbs(pathname) : getBlogPostBreadcrumbs(postTitle)

  if (breadcrumbs.length <= 1) return null

  return (
    <nav
      aria-label="Breadcrumb"
      className="not-prose mb-6 pt-1 pl-1 overflow-x-auto scrollbar-none"
    >
      <ol className="flex items-center space-x-2 text-sm whitespace-nowrap">
        {breadcrumbs.map((crumb, index) => {
          const isLast = index === breadcrumbs.length - 1
          const uniqueKey = `breadcrumb-${index}-${crumb.href ?? crumb.label}`

          return (
            <li key={uniqueKey} className={`flex items-center ${isLast ? 'min-w-0' : 'shrink-0'}`}>
              {index > 0 && <ChevronRight className="w-4 h-4 mx-2 shrink-0 text-fg-muted" />}
              {isLast || crumb.href == null || crumb.href === '' ? (
                <span aria-current={isLast ? 'page' : undefined} className="truncate text-fg-muted">
                  {crumb.label}
                </span>
              ) : (
                <a href={crumb.href} className="text-fg-secondary hover:text-fg transition-colors">
                  {crumb.label}
                </a>
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
