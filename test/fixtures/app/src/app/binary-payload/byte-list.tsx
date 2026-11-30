'use client'

// oxlint-disable-next-line typescript/prefer-readonly-parameter-types
export default function ByteList({ bytes }: Readonly<{ bytes: Uint8Array }>) {
  return <p data-testid="bytes">{Array.from(bytes).join(',')}</p>
}
