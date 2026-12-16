import type { LayoutProps } from 'rari'

export default async function ServerLayout({ children }: LayoutProps) {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 50)
  })

  return (
    <section data-testid="server-layout">
      <p>Server layout</p>
      {children}
    </section>
  )
}
