import ByteList from './byte-list'

export default function BinaryPayloadPage() {
  return (
    <main>
      <h1>Binary payload</h1>
      <ByteList bytes={new Uint8Array([0xff, 0x00, 0x0a, 0x7f])} />
      <a href="/">Home</a>
    </main>
  )
}
