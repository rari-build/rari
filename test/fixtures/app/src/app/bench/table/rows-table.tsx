'use client'

interface Row {
  readonly id: string
  readonly name: string
}

export default function RowsTable({ rows }: Readonly<{ rows: readonly Row[] }>) {
  return (
    <table>
      <tbody>
        {rows.map(row => (
          <tr key={row.id}>
            <td>{row.id}</td>
            <td>{row.name}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
