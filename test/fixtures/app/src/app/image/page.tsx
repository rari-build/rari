import { Image } from 'rari/image'

export default function ImagePage() {
  return (
    <main>
      <h1>Image</h1>
      <Image src="/images/cache-fixture.png" alt="Fixture" width={64} height={64} />
    </main>
  )
}
