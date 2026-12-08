import process from 'node:process'

const DEFAULT_SERVER_PORT = 3000

function parsePort(value: string | undefined): number | null {
  if (value == null || value === '') return null
  const port = Number(value)
  return Number.isFinite(port) ? port : null
}

export function getRariServerPort(): number {
  return parsePort(process.env.PORT) ?? DEFAULT_SERVER_PORT
}

export function getRariServerUrl(): string {
  return `http://localhost:${getRariServerPort()}`
}
