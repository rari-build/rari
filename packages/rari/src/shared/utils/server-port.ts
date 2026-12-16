import { createServer } from 'node:net'
import process from 'node:process'
import { getErrnoCode } from './type-guards'

const DEFAULT_SERVER_PORT = 3000
const MAX_PORT = 65535
const PORT_POLL_MS = 100
const RARI_HOST = '127.0.0.1'
const WILDCARD_HOSTS = ['0.0.0.0', '::'] as const
const CONFLICTING_HOSTS = ['::1', ...WILDCARD_HOSTS] as const
const UNAVAILABLE_HOST_CODES = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT'])

export interface VitePortOptions {
  readonly port: number
  readonly host?: string | boolean
  readonly strictPort?: boolean
}

let claimedPort: number | null = null

function parsePort(value: string | undefined): number | null {
  if (value == null || value === '') return null
  const port = Number(value)
  return Number.isFinite(port) ? port : null
}

async function bindError(host: string, port: number): Promise<Error | null> {
  return new Promise(resolve => {
    const probe = createServer()
    probe.once('error', resolve)
    probe.listen({ host, port, ipv6Only: host === '::' }, () => {
      probe.close(() => {
        resolve(null)
      })
    })
  })
}

async function isPortFreeOn(host: string, port: number): Promise<boolean> {
  const error = await bindError(host, port)
  if (error == null) return true

  const code = getErrnoCode(error)
  if (code === 'EADDRINUSE') return false
  if (host !== RARI_HOST && code != null && UNAVAILABLE_HOST_CODES.has(code)) return true
  throw error
}

async function isPortFree(port: number): Promise<boolean> {
  for (const host of [RARI_HOST, ...CONFLICTING_HOSTS]) {
    if (!(await isPortFreeOn(host, port))) return false
  }
  return true
}

async function findFreePort(from: number, excluded: number): Promise<number> {
  for (let port = from; port <= MAX_PORT; port += 1) {
    if (port !== excluded && (await isPortFree(port))) return port
  }
  throw new Error(`[rari] No free port found from ${from} up`)
}

async function canViteUsePort(port: number, host: VitePortOptions['host']): Promise<boolean> {
  const ownHosts = host === true ? [] : [typeof host === 'string' ? host : 'localhost']
  for (const candidate of [...WILDCARD_HOSTS, ...ownHosts]) {
    if (getErrnoCode(await bindError(candidate, port)) === 'EADDRINUSE') return false
  }
  return true
}

async function predictVitePort({ port, host, strictPort }: VitePortOptions): Promise<number> {
  if (strictPort === true) return port
  for (let candidate = port; candidate <= MAX_PORT; candidate += 1) {
    if (await canViteUsePort(candidate, host)) return candidate
  }
  return port
}

export async function claimRariServerPort(vite: VitePortOptions): Promise<number> {
  if (claimedPort != null) return claimedPort

  const requested = parsePort(process.env.PORT)
  const vitePort = await predictVitePort(vite)
  if (requested != null && !(await isPortFree(requested))) {
    throw new Error(
      `[rari] Port ${requested} (from PORT) is already in use. Stop the process using it or set a different PORT.`,
    )
  }

  if (requested != null && requested === vitePort) {
    throw new Error(
      `[rari] Port ${requested} (from PORT) is also the port Vite will use. Set a different PORT or change server.port in your Vite config.`,
    )
  }

  const port = requested ?? (await findFreePort(DEFAULT_SERVER_PORT, vitePort))
  if (requested == null && port !== DEFAULT_SERVER_PORT)
    console.warn(
      `[rari] Port ${DEFAULT_SERVER_PORT} is not available, using ${port} for the rari server instead`,
    )

  claimedPort = port
  return port
}

export async function waitForPortToFree(
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!(await isPortFree(port))) {
    if (signal?.aborted === true || Date.now() >= deadline) return false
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
