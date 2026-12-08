import { PathnameLabel } from './pathname-label'

export default function RouterSsrPage() {
  return (
    <div>
      <h1 data-testid="page-title">Router during SSR</h1>
      <PathnameLabel />
    </div>
  )
}
