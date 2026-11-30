import RowsTable from './rows-table'

function rowId(index: number): string {
  let seed = (index + 1) >>> 0
  let hex = ''
  for (let i = 0; i < 24; i++) {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
    hex += ((seed >>> 16) % 16).toString(16)
  }
  const prefix = index.toString(16).padStart(8, '0')
  return `${prefix}-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12)}`
}

export default async function BenchTablePage() {
  const rows = await Promise.resolve(
    Array.from({ length: 1000 }, (_, i) => ({ id: rowId(i), name: `Row ${i + 1}` })),
  )
  return (
    <main>
      <h1>Bench table</h1>
      <RowsTable rows={rows} />
    </main>
  )
}
