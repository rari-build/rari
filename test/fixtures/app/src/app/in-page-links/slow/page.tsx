export default function SlowPage() {
  return (
    <div>
      <h1>Slow page</h1>
      <SlowPart />
    </div>
  )
}

async function SlowPart() {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 1500)
  })
  return <p>Slow part</p>
}
