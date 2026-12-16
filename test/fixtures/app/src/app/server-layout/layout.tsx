import type { LayoutProps } from 'rari'

export default async function ServerLayout({ children }: LayoutProps) {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 50)
  })

  return (
    <>
      <p>Server layout</p>
      <section data-testid="server-layout">{children}</section>
    </>
  )
}
