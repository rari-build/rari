import { createServer } from 'node:net'
import process from 'node:process'
import { getErrnoCode } from './type-guards'

const DEFAULT_SERVER_PORT = 3000
const MAX_PORT = 65535
const PORT_POLL_MS = 100
const PROBED_HOSTS = ['127.0.0.1', '::1', '0.0.0.0', '::'] as const

let claimedPort: number | null = null

function parsePort(value: string | undefined): number | null {
  if (value == null || value === '') return null
  const port = Number(value)
  return Number.isFinite(port) ? port : null
}

async function isPortFreeOn(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createServer()
    probe.once('error', (error: unknown) => {
      resolve(getErrnoCode(error) !== 'EADDRINUSE')
    })
    probe.listen({ host, port, ipv6Only: host === '::' }, () => {
      probe.close(() => {
        resolve(true)
      })
    })
  })
}

async function isPortFree(port: number): Promise<boolean> {
  for (const host of PROBED_HOSTS) {
    if (!(await isPortFreeOn(host, port))) return false
  }
  return true
}

async function findFreePort(from: number): Promise<number> {
  for (let port = from; port <= MAX_PORT; port += 1) {
    if (await isPortFree(port)) return port
  }
  throw new Error(`[rari] No free port found from ${from} up`)
}

export async function claimRariServerPort(): Promise<number> {
  if (claimedPort != null) return claimedPort

  const requested = parsePort(process.env.PORT)
  if (requested != null && !(await isPortFree(requested))) {
    throw new Error(
      `[rari] Port ${requested} (from PORT) is already in use. Stop the process using it or set a different PORT.`,
    )
  }

  const port = requested ?? (await findFreePort(DEFAULT_SERVER_PORT))
  if (requested == null && port !== DEFAULT_SERVER_PORT)
    console.warn(
      `[rari] Port ${DEFAULT_SERVER_PORT} is in use, using ${port} for the rari server instead`,
    )

  claimedPort = port
  return port
}

export async function waitForPortToFree(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!(await isPortFree(port))) {
    if (Date.now() >= deadline) return false
    await new Promise(resolve => {
      setTimeout(resolve, PORT_POLL_MS)
    })
  }
  return true
}

export function getRariServerPort(): number {
  return claimedPort ?? parsePort(process.env.PORT) ?? DEFAULT_SERVER_PORT
}

export function getRariServerUrl(): string {
  return `http://localhost:${getRariServerPort()}`
}
