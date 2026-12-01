export async function GET() {
  const immediate = await new Promise<string>(resolve => {
    setImmediate(resolve, 'ran')
  })
  const cancelled = await new Promise<boolean>(resolve => {
    const handle = setImmediate(() => {
      resolve(false)
    })
    clearImmediate(handle)
    setTimeout(() => {
      resolve(true)
    }, 5)
  })

  return Response.json({
    immediate,
    cancelled,
    byteLength: Buffer.byteLength('View →'),
    base64: Buffer.from('rari').toString('base64'),
    isBuffer: Buffer.isBuffer(Buffer.alloc(1)),
  })
}
