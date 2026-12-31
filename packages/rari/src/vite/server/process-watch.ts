import process from 'node:process'
import { isRecord } from '@/shared/utils/type-guards'

export const DEV_CLI_PID_ENV = 'RARI_DEV_CLI_PID'

const WATCH_INTERVAL_MS = 1000

export function parseProcessId(value: string | undefined): number | null {
  const pid = Number(value)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return isRecord(error) && error.code === 'EPERM'
  }
}

export function watchProcess(
  pid: number,
  onExit: () => void,
  intervalMs = WATCH_INTERVAL_MS,
): () => void {
  const timer = setInterval(() => {
    if (isRunning(pid)) return
    clearInterval(timer)
    onExit()
  }, intervalMs)
  timer.unref()

  return () => {
    clearInterval(timer)
  }
}
