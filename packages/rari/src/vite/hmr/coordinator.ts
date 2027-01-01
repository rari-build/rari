import type { ViteDevServer } from 'vite-plus'
import type { ComponentRebuildResult, ServerComponentBuilder } from '../server/build'
import type { RariDevServer } from '../server/rari-dev-server'
import path from 'node:path'
import process from 'node:process'
import { throwIfNotOk } from '@/shared/utils/http'
import { toPosixPath } from '@/shared/utils/path'
import { errorMessage, isError, isRecord, toError } from '@/shared/utils/type-guards'
import { HMRErrorHandler } from './error-handler'
import { walkImporters } from './import-graph'

type HmrLogType = 'info' | 'success' | 'warning' | 'error'

interface SuccessfulRebuildResult {
  success: true
  componentId: string
  filePath: string
  relativePath: string
}

interface FailedRebuildResult {
  success: false
  filePath: string
  relativePath: string
  error: Error
}

function isSuccessfulRebuildResult(value: unknown): value is SuccessfulRebuildResult {
  return (
    isRecord(value) &&
    value.success === true &&
    typeof value.componentId === 'string' &&
    typeof value.filePath === 'string' &&
    typeof value.relativePath === 'string'
  )
}

function isFailedRebuildResult(value: unknown): value is FailedRebuildResult {
  return (
    isRecord(value) &&
    value.success === false &&
    typeof value.filePath === 'string' &&
    typeof value.relativePath === 'string' &&
    isError(value.error)
  )
}

function isHmrLogType(value: string): value is HmrLogType {
  return value === 'info' || value === 'success' || value === 'warning' || value === 'error'
}

type RariServerConnection = Readonly<Pick<RariDevServer, 'url' | 'requestHeaders'>>

export class HMRCoordinator {
  private readonly serverComponentBuilder: ServerComponentBuilder
  private readonly server: RariServerConnection
  private readonly pendingUpdates = new Map<string, NodeJS.Timeout>()
  private readonly pendingFiles = new Set<string>()
  private batchTimer: NodeJS.Timeout | null = null
  private clientCodeTimer: NodeJS.Timeout | null = null
  private clientCodeNeedsReload = false
  private switchedFiles = new Set<string>()
  private reloadingSwitchedFiles = new Set<string>()
  private clientCodeReload: Promise<void> = Promise.resolve()
  private readonly DEBOUNCE_DELAY = 200
  private readonly errorHandler: HMRErrorHandler
  private logBatch: Array<{ type: HmrLogType; message: string; timestamp: number }> = []
  private logBatchTimer: NodeJS.Timeout | null = null
  private readonly LOG_BATCH_DELAY = 500

  constructor(
    // oxlint-disable-next-line typescript/prefer-readonly-parameter-types ServerComponentBuilder is a stateful builder with internal mutable caches
    builder: ServerComponentBuilder,
    server: RariServerConnection,
  ) {
    this.serverComponentBuilder = builder
    this.server = server
    this.errorHandler = new HMRErrorHandler({
      maxErrors: 5,
      resetTimeout: 30000,
    })
  }

  getErrorCount(): number {
    return this.errorHandler.getErrorCount()
  }

  async handleClientComponentUpdate(filePath: string, server: ViteDevServer): Promise<void> {
    const relativePath = path.relative(process.cwd(), filePath)

    try {
      const module = server.moduleGraph.getModuleById(filePath)

      if (module) {
        server.moduleGraph.invalidateModule(module)

        this.errorHandler.reset()
      } else {
        this.queueLog('warning', `Client component module not found in graph: ${relativePath}`)
      }
    } catch (error) {
      const message = errorMessage(error, String(error))
      this.queueLog('error', `Failed to update client component: ${relativePath} - ${message}`)
      this.errorHandler.recordError(toError(error))
    }

    return Promise.resolve()
  }

  updateClientCode(filePath: string, server: ViteDevServer): void {
    for (const file of this.serverComponentBuilder.updateClientComponentList(filePath))
      this.switchedFiles.add(file)
    if (this.clientCodeTimer) clearTimeout(this.clientCodeTimer)
    this.clientCodeTimer = setTimeout(() => {
      this.startClientCodeReload(server)
    }, this.DEBOUNCE_DELAY)
  }

  private startClientCodeReload(server: ViteDevServer): void {
    if (this.clientCodeTimer) clearTimeout(this.clientCodeTimer)
    this.clientCodeTimer = null
    this.clientCodeReload = this.clientCodeReload.then(async () => this.rebuildClientCode(server))
  }

  private async afterNewClientComponents<T>(
    server: ViteDevServer,
    rebuild: () => Promise<T>,
  ): Promise<T> {
    if (this.switchedFiles.size === 0 && this.reloadingSwitchedFiles.size === 0) return rebuild()

    let finishedReload: Promise<void>
    do {
      if (this.clientCodeTimer) this.startClientCodeReload(server)
      finishedReload = this.clientCodeReload
      await finishedReload
    } while (
      finishedReload !== this.clientCodeReload ||
      (this.switchedFiles.size > 0 && this.clientCodeTimer)
    )
    return rebuild()
  }

  private async rebuildClientCode(server: ViteDevServer): Promise<void> {
    const switched = this.switchedFiles
    this.reloadingSwitchedFiles = switched
    this.switchedFiles = new Set()
    try {
      const rebuilt = await this.serverComponentBuilder.rebuildSSRClientComponents(
        this.clientCodeNeedsReload,
      )
      this.clientCodeNeedsReload ||= rebuilt
      const failed = this.clientCodeNeedsReload
        ? await this.reloadClientComponents()
        : new Set<string>()
      const { loaded = [], stillFailing = [] } = Object.groupBy(switched, file =>
        failed.has(toPosixPath(file)) ? 'stillFailing' : 'loaded',
      )
      this.switchedFiles = this.switchedFiles.union(new Set(stillFailing))
      if (switched.size > 0) this.refreshBrowserClientList(server)
      await this.showNewClientComponents(loaded, server)
    } catch (error) {
      this.switchedFiles = this.switchedFiles.union(switched)
      this.queueLog(
        'error',
        `Failed to update client components on the server: ${errorMessage(error, String(error))}`,
      )
    } finally {
      this.reloadingSwitchedFiles = new Set()
    }
  }

  private async reloadClientComponents(): Promise<Set<string>> {
    const { failed } = await this.postHmrAction({ action: 'reload-client-components' })
    const failedToLoad = Array.isArray(failed) ? failed.map(String) : []
    this.clientCodeNeedsReload = failedToLoad.length > 0
    if (this.clientCodeNeedsReload)
      this.queueLog('error', `The server couldn't load: ${failedToLoad.join(', ')}`)

    const projectRoot = this.serverComponentBuilder.getProjectRoot()
    return new Set(failedToLoad.map(id => toPosixPath(path.resolve(projectRoot, id))))
  }

  private async showNewClientComponents(
    switched: readonly string[],
    server: ViteDevServer,
  ): Promise<void> {
    const added = switched.filter(file => this.detectComponentType(file) === 'client')
    if (added.length === 0) return

    const dependentPages = this.collectDependentPageComponents(added)
    for (const page of dependentPages) this.serverComponentBuilder.invalidateBuildCacheFor(page)
    await this.rebuildAndReport(dependentPages, server)
    for (const file of added)
      server.hot.send('rari:server-component-updated', { id: file, t: Date.now() })
  }

  private refreshBrowserClientList(server: ViteDevServer): void {
    const { moduleGraph } = server.environments.client
    const entry = moduleGraph.getModuleById('virtual:rari-entry-client.ts')
    if (entry != null) moduleGraph.invalidateModule(entry)
  }

  async rebuildAndNotifyNow(
    filePath: string,
    server?: ViteDevServer,
  ): Promise<ComponentRebuildResult> {
    if (server == null) return this.rebuildAndNotify(filePath)
    return this.afterNewClientComponents(server, async () =>
      this.rebuildAndNotify(filePath, server),
    )
  }

  private async rebuildAndNotify(
    filePath: string,
    server?: ViteDevServer,
  ): Promise<ComponentRebuildResult> {
    this.serverComponentBuilder.invalidateBuildCacheFor(filePath)
    const result = await this.serverComponentBuilder.rebuildComponent(filePath)

    if (!result.success) {
      throw new Error(result.error != null && result.error !== '' ? result.error : 'Build failed')
    }

    await this.notifyRustServer(result.componentId, result.bundlePath)

    if (server != null) {
      server.hot.send('rari:server-component-updated', {
        id: result.componentId,
        t: Date.now(),
      })
    }

    return result
  }

  async handleServerComponentUpdate(filePath: string, server: ViteDevServer): Promise<void> {
    this.pendingFiles.add(filePath)

    const existingTimer = this.pendingUpdates.get(filePath)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.pendingUpdates.delete(filePath)
    }

    if (this.batchTimer) clearTimeout(this.batchTimer)

    this.batchTimer = setTimeout(() => {
      void this.afterNewClientComponents(server, async () => {
        const filesToProcess = [...this.pendingFiles]
        this.pendingFiles.clear()
        this.batchTimer = null

        if (filesToProcess.length === 0) return

        const dependentPages = this.collectDependentPageComponents(filesToProcess)
        for (const dep of dependentPages) this.serverComponentBuilder.invalidateBuildCacheFor(dep)
        await this.rebuildAndReport([...filesToProcess, ...dependentPages], server)
      })
    }, this.DEBOUNCE_DELAY)

    return Promise.resolve()
  }

  private async rebuildAndReport(files: readonly string[], server: ViteDevServer): Promise<void> {
    const results = await Promise.allSettled(
      files.map(async file => {
        const relativePath = path.relative(process.cwd(), file)

        try {
          const result = await this.serverComponentBuilder.rebuildComponent(file)

          if (!result.success)
            throw new Error(
              result.error != null && result.error !== '' ? result.error : 'Build failed',
            )

          await this.notifyRustServer(result.componentId, result.bundlePath)

          return {
            success: true,
            componentId: result.componentId,
            filePath: file,
            relativePath,
          }
        } catch (error) {
          return {
            success: false,
            filePath: file,
            relativePath,
            error: toError(error),
          }
        }
      }),
    )

    const successful: Array<{ componentId: string; filePath: string; relativePath: string }> = []
    const failed: Array<{ filePath: string; relativePath: string; error: Error }> = []

    results.forEach(result => {
      if (result.status === 'fulfilled' && isSuccessfulRebuildResult(result.value)) {
        successful.push(result.value)
      } else if (result.status === 'fulfilled' && isFailedRebuildResult(result.value)) {
        failed.push(result.value)
      } else if (result.status === 'rejected') {
        failed.push({
          filePath: '',
          relativePath: 'unknown',
          error: new Error(String(result.reason)),
        })
      }
    })

    if (successful.length > 0) {
      const timestamp = Date.now()

      successful.forEach(({ componentId }) => {
        server.hot.send('rari:server-component-updated', {
          id: componentId,
          t: timestamp,
        })
      })

      this.errorHandler.reset()

      server.ws.send({
        type: 'custom',
        event: 'rari:hmr-error-cleared',
        data: { t: timestamp },
      })
    }

    if (failed.length > 0) {
      const timestamp = Date.now()

      failed.forEach(({ relativePath, error }) => {
        const message = error.message
        const errorStack = (error.stack != null && error.stack !== '' ? error.stack : '').substring(
          0,
          500,
        )

        this.queueLog('error', `Failed to rebuild: ${relativePath} - ${message}`)

        this.errorHandler.recordError(error)

        server.ws.send({
          type: 'custom',
          event: 'rari:hmr-error',
          data: {
            msg: message,
            stack: errorStack,
            file: relativePath,
            t: timestamp,
            count: this.errorHandler.getErrorCount(),
            max: 5,
          },
        })
      })

      if (this.errorHandler.hasReachedMaxErrors()) {
        this.queueLog(
          'error',
          `Maximum error count reached (${this.errorHandler.getErrorCount()}). ` +
            'Consider restarting the dev server if issues persist.',
        )
      }
    }
  }

  private relativeBundlePathInsideProject(bundlePath: string): string {
    const relativeBundlePath = toPosixPath(bundlePath)
    if (!path.isAbsolute(bundlePath)) return relativeBundlePath

    const relative = toPosixPath(
      path.relative(this.serverComponentBuilder.getProjectRoot(), bundlePath),
    )
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Bundle path must be inside the project root: ${bundlePath}`)
    }
    return relative
  }

  private successfulHmrResponse(
    parsed: unknown,
    responseText: string,
    status: number,
  ): Record<string, unknown> {
    if (!isRecord(parsed)) {
      throw new Error(
        `Invalid server response (status ${status}): expected object, got ${typeof parsed}. ` +
          `Response body: ${responseText.substring(0, 200)}${responseText.length > 200 ? '...' : ''}`,
      )
    }

    if (parsed.success === true) return parsed

    const message =
      typeof parsed.message === 'string' && parsed.message !== ''
        ? parsed.message
        : typeof parsed.error === 'string' && parsed.error !== ''
          ? parsed.error
          : 'Component reload failed'
    throw new Error(message)
  }

  async updateLayoutCss(hrefs: readonly string[]): Promise<void> {
    await this.postHmrAction({ action: 'set-layout-css', hrefs })
  }

  private async notifyRustServer(componentId: string, bundlePath: string): Promise<void> {
    await this.postHmrAction({
      action: 'reload-component',
      component_id: componentId,
      bundle_path: this.relativeBundlePathInsideProject(bundlePath),
    })
  }

  private async postHmrAction(
    action: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    try {
      const serverUrl = this.server.url
      if (serverUrl == null) throw new Error('The rari server is not running')

      const response = await fetch(`${serverUrl}/_rari/hmr`, {
        method: 'POST',
        headers: this.server.requestHeaders,
        body: JSON.stringify(action),
      })

      await throwIfNotOk(response)

      const responseText = await response.text()

      let parsed: unknown
      try {
        parsed = JSON.parse(responseText)
      } catch (parseError) {
        throw new Error(
          `Failed to parse server response (status ${response.status}): ${errorMessage(parseError, String(parseError))}. ` +
            `Response body: ${responseText.substring(0, 200)}${responseText.length > 200 ? '...' : ''}`,
        )
      }

      return this.successfulHmrResponse(parsed, responseText, response.status)
    } catch (error) {
      console.error(`[rari] HMR: Failed to notify Rust server:`, error)
      throw error
    }
  }

  private collectDependentPageComponents(changedFiles: readonly string[]): string[] {
    const dependentPages = walkImporters(
      this.serverComponentBuilder.getImportGraph(),
      changedFiles,
      importer => importer.includes('/app/') || importer.includes('\\app\\'),
      importer => this.detectComponentType(importer) === 'client',
    )

    return [...dependentPages]
  }

  detectComponentType(filePath: string): 'client' | 'server' | 'unknown' {
    try {
      const analysis = this.serverComponentBuilder.getModuleAnalysis(filePath)
      return analysis.topLevelUseClient ? 'client' : 'server'
    } catch {
      return 'unknown'
    }
  }

  private queueLog(type: HmrLogType, message: string): void {
    this.logBatch.push({
      type,
      message,
      timestamp: Date.now(),
    })

    if (this.logBatchTimer) clearTimeout(this.logBatchTimer)

    this.logBatchTimer = setTimeout(() => {
      this.flushLogs()
    }, this.LOG_BATCH_DELAY)
  }

  private flushLogs(): void {
    if (this.logBatch.length === 0) return

    const grouped = Object.groupBy(this.logBatch, log => log.type)

    for (const [type, logs] of Object.entries(grouped)) {
      if (!isHmrLogType(type)) continue

      if (logs.length === 1) {
        const log = logs[0]
        this.outputLog(type, log.message)
      } else {
        const messages = logs.map(l => l.message).join('\n  • ')
        this.outputLog(type, `${logs.length} updates:\n  • ${messages}`)
      }
    }

    this.logBatch = []
    this.logBatchTimer = null
  }

  private outputLog(type: HmrLogType, message: string): void {
    const prefix = '[rari] HMR:'

    switch (type) {
      case 'success':
        console.warn(`\x1B[32m${prefix}\x1B[0m ${message}`)
        break
      case 'warning':
        console.warn(`\x1B[33m${prefix}\x1B[0m ${message}`)
        break
      case 'error':
        console.error(`\x1B[31m${prefix}\x1B[0m ${message}`)
        break
      case 'info':
      default:
        console.warn(`${prefix} ${message}`)
        break
    }
  }

  dispose(): void {
    if (this.logBatchTimer) {
      clearTimeout(this.logBatchTimer)
      this.flushLogs()
    }

    if (this.batchTimer) {
      clearTimeout(this.batchTimer)
      this.batchTimer = null
    }

    if (this.clientCodeTimer) {
      clearTimeout(this.clientCodeTimer)
      this.clientCodeTimer = null
    }

    for (const timer of this.pendingUpdates.values()) clearTimeout(timer)

    this.pendingUpdates.clear()
    this.pendingFiles.clear()
    this.errorHandler.dispose()
  }
}
