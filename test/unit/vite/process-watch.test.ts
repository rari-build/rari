import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { parseProcessId, watchProcess } from '@rari/vite/server/process-watch'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

const INTERVAL_MS = 20

describe('watchProcess', () => {
  let child: ChildProcess | null = null

  async function startProcess(): Promise<number> {
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    await once(child, 'spawn')
    if (child.pid == null) throw new Error('expected a process id')
    return child.pid
  }

  afterEach(() => {
    child?.kill('SIGKILL')
    child = null
  })

  it('reports once when the process is force-killed', async () => {
    const onExit = vi.fn<() => void>()
    const stop = watchProcess(await startProcess(), onExit, INTERVAL_MS)
    await setTimeout(INTERVAL_MS * 5)
    expect(onExit).not.toHaveBeenCalled()

    child?.kill('SIGKILL')
    await expect.poll(() => onExit.mock.calls.length).toBe(1)
    await setTimeout(INTERVAL_MS * 5)
    expect(onExit).toHaveBeenCalledTimes(1)
    stop()
  })

  it('stays quiet once stopped', async () => {
    const onExit = vi.fn<() => void>()
    const stop = watchProcess(await startProcess(), onExit, INTERVAL_MS)
    stop()

    child?.kill('SIGKILL')
    await setTimeout(INTERVAL_MS * 10)
    expect(onExit).not.toHaveBeenCalled()
  })
})

describe('parseProcessId', () => {
  it.each([
    ['4321', 4321],
    [undefined, null],
    ['', null],
    ['0', null],
    ['-1', null],
    ['12abc', null],
  ])('reads %j as %j', (value, expected) => {
    expect(parseProcessId(value)).toBe(expected)
  })
})
