import RowsTable from './rows-table'

function rowId(index: number): string {
  let hex = ''
  let seed = (index + 1) * 2_654_435_761
  for (let i = 0; i < 32; i++) {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    hex += (seed % 16).toString(16)
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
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
