import process from 'node:process'

const DEFAULT_SERVER_PORT = 3000

export function getRequestedServerPort(): number | null {
  const value = process.env.PORT
  if (value == null || value === '') return null
  const port = Number(value)
  return Number.isFinite(port) ? port : null
}

export function getRariServerPort(): number {
  return getRequestedServerPort() ?? DEFAULT_SERVER_PORT
}
