import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vite-plus/test'

interface FlightPayload {
  text: string
  binary?: Uint8Array
}

const jsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../crates/rari/src/rendering/base/js',
)
const source = ['stream_utils.ts', 'flight_renderer.ts']
  .map(file => stripTypeScriptTypes(fs.readFileSync(path.join(jsDir, file), 'utf8')))
  .join('\n')

function renderer(payload: Uint8Array): (element: unknown) => Promise<FlightPayload> {
  const sandbox: Record<string, unknown> = { TextDecoder, TextEncoder, console }
  sandbox.g = sandbox
  sandbox['~flightServer'] = {
    renderToPipeableStream: () => ({
      pipe(destination: Readonly<{ write: (chunk: Uint8Array) => boolean; end: () => void }>) {
        destination.write(payload.subarray(0, 3))
        destination.write(payload.subarray(3))
        destination.end()
      },
      abort() {},
    }),
  }
  vm.runInNewContext(source, sandbox)

  const render: unknown = sandbox.renderToFlightPayload
  if (!isRenderer(render))
    throw new TypeError('flight_renderer.ts did not define renderToFlightPayload')

  return render
}

function isRenderer(value: unknown): value is (element: unknown) => Promise<FlightPayload> {
  return typeof value === 'function'
}

describe('renderToFlightPayload', () => {
  it('returns the exact text and no binary copy for a UTF-8 payload', async () => {
    const text = '0:["$","p",null,{"children":"héllo ✓"}]\n'
    const payload = await renderer(new TextEncoder().encode(text))(null)

    expect(payload.text).toBe(text)
    expect(payload.binary).toBeUndefined()
  })

  it('keeps the raw bytes when the payload is not valid UTF-8', async () => {
    const bytes = new Uint8Array([...new TextEncoder().encode('1:o2,'), 0xff, 0xfe, 0x0a])
    const payload = await renderer(bytes)(null)

    expect(Array.from(payload.binary ?? [])).toEqual(Array.from(bytes))
  })
})
