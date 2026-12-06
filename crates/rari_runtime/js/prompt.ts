// Copyright 2018-2026 the Deno authors. MIT license.

const { core, primordials } = __bootstrap
const { ArrayPrototypePush, StringPrototypeCharCodeAt, Uint8Array } = primordials

const { stdin } = core.loadExtScript('ext:deno_io/12_io.js')

const LF = StringPrototypeCharCodeAt('\n', 0)
const CR = StringPrototypeCharCodeAt('\r', 0)

function alert(message: string = 'Alert'): void {
  if (!stdin.isTerminal()) {
    return
  }

  core.print(`${message} [Enter] `, false)

  readLineFromStdinSync()
}

function confirm(message: string = 'Confirm'): boolean {
  if (!stdin.isTerminal()) {
    return false
  }

  core.print(`${message} [y/N] `, false)

  const answer = readLineFromStdinSync()

  return answer === 'Y' || answer === 'y'
}

function prompt(message: string = 'Prompt', defaultValue?: string): string | null {
  defaultValue ??= ''

  if (!stdin.isTerminal()) {
    return null
  }

  const formattedMessage = message.length === 0 ? '' : `${message} `
  const hint = defaultValue.length === 0 ? '' : `[${defaultValue}] `
  core.print(`${formattedMessage}${hint}`, false)

  const answer = readLineFromStdinSync()
  if (answer === null) return null
  return answer.length === 0 ? defaultValue : answer
}

const byte = new Uint8Array(1)

function readByte(): number | null {
  const n = stdin.readSync(byte)
  return n === null || n === 0 ? null : byte[0]
}

function readLineFromStdinSync(): string | null {
  const buf: number[] = []
  let next = readByte()
  if (next === null) return null

  while (next !== null && next !== LF) {
    if (next === CR) {
      next = readByte()
      if (next === LF) break
      ArrayPrototypePush(buf, CR)
      continue
    }
    ArrayPrototypePush(buf, next)
    next = readByte()
  }
  return core.decode(new Uint8Array(buf))
}

export { alert, confirm, prompt }
