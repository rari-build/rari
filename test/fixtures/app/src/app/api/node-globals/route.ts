export async function GET() {
  const immediate = await new Promise<string>(resolve => {
    setImmediate(resolve, 'ran')
  })
  let cancelledRan = false
  const handle = setImmediate(() => {
    cancelledRan = true
  })
  clearImmediate(handle)
  await new Promise<void>(resolve => {
    setImmediate(resolve)
  })
  const cancelled = !cancelledRan

  return Response.json({
    immediate,
    cancelled,
    byteLength: Buffer.byteLength('View →'),
    base64: Buffer.from('rari').toString('base64'),
    isBuffer: Buffer.isBuffer(Buffer.alloc(1)),
  })
}
