import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import process from 'node:process'
import { createInterface } from 'node:readline'

const LISTENING_LINE = /^rari dev server listening on (http:\/\/127\.0\.0\.1:\d+)$/
const FORCE_KILL_DELAY_MS = 5000

const stoppingServers = new Set<Promise<void>>()

export class RariDevServer {
  private readonly token = randomBytes(32).toString('hex')
  readonly requestHeaders: Readonly<Record<string, string>> = {
    'Content-Type': 'application/json',
    'x-rari-dev-token': this.token,
  }

  private child: ChildProcess | null = null
  private currentUrl: string | null = null
  private stopped = false
  private settle: () => void = () => {}
  private readonly settled = new Promise<void>(resolve => {
    this.settle = resolve
  })

  get url(): string | null {
    return this.currentUrl
  }

  async start(
    command: string,
    args: readonly string[],
    // oxlint-disable-next-line typescript/prefer-readonly-parameter-types
    options: Readonly<Pick<SpawnOptions, 'cwd' | 'env'>>,
  ): Promise<string | null> {
    await Promise.all(stoppingServers)
    if (this.stopped) return null

    const child = spawn(command, args, {
      ...options,
      env: {
        ...(options.env ?? process.env),
        RARI_DEV_TOKEN: this.token,
        RARI_EXIT_WITH_PARENT: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child

    createInterface({ input: child.stdout }).on('line', line => {
      this.handleOutput(line)
    })
    child.stderr.on('data', (data: Buffer) => {
      const output = data.toString().trim()
      if (output && !output.includes('warning')) console.error(output)
    })
    child.on('error', error => {
      this.markStopped()
      console.error('Failed to start rari server:', error.message)
      if (error.message.includes('ENOENT'))
        console.error('   Binary not found. Please ensure rari is properly installed.')
    })
    child.on('exit', (code, signal) => {
      this.markStopped()
      if (signal) console.error(`rari server stopped by signal ${signal}`)
      else if (code === 0) console.error('rari server stopped successfully')
      else if (code != null) console.error(`rari server exited with code ${code}`)
    })

    await this.settled
    return this.currentUrl
  }

  async waitForUrl(timeoutMs: number): Promise<string | null> {
    if (this.currentUrl != null || this.stopped) return this.currentUrl

    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs)
    })
    await Promise.race([this.settled, timedOut])
    clearTimeout(timer)
    return this.currentUrl
  }

  close(): void {
    const { child } = this
    this.markStopped()
    if (child?.pid == null) return

    const exited = new Promise<void>(resolve => {
      const forceKillTimer = setTimeout(() => {
        child.kill('SIGKILL')
      }, FORCE_KILL_DELAY_MS)
      forceKillTimer.unref()
      child.once('exit', () => {
        clearTimeout(forceKillTimer)
        stoppingServers.delete(exited)
        resolve()
      })
    })
    stoppingServers.add(exited)
    child.kill('SIGTERM')
  }

  private handleOutput(line: string): void {
    const url = this.currentUrl == null ? LISTENING_LINE.exec(line)?.[1] : undefined
    if (url == null) {
      if (line.trim() !== '') console.error(line)
      return
    }
    if (this.stopped) return
    this.currentUrl = url
    this.settle()
  }

  private markStopped(): void {
    this.child = null
    this.currentUrl = null
    this.stopped = true
    this.settle()
  }
}

const rariDevServers = new WeakMap<object, RariDevServer>()

// oxlint-disable-next-line typescript/prefer-readonly-parameter-types
export function setRariDevServer(viteConfig: object, server: RariDevServer): void {
  rariDevServers.set(viteConfig, server)
}

export function getRariDevServer(viteConfig: object): RariDevServer | null {
  return rariDevServers.get(viteConfig) ?? null
}
