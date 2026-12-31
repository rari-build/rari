import type { Plugin, Rolldown } from 'vite-plus'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { rari } from '@rari/vite'
import { createBuilder } from 'vite-plus'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

let root = ''

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rari-image-chunk-')))
  write('package.json', '{"name":"app","type":"module"}')
  write('node_modules/rari/package.json', '{"name":"rari","version":"1.0.0","type":"module"}')
  write('node_modules/rari/dist/router.mjs', "globalThis.log('router code')\n")
  write('node_modules/rari/dist/image.mjs', "globalThis.log('image code')\n")
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function write(file: string, content: string): void {
  const full = path.join(root, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}

async function filesLoadedUpFront(): Promise<string> {
  const chunks = new Map<string, Pick<Rolldown.OutputChunk, 'code' | 'imports' | 'isEntry'>>()
  const entry: Plugin = {
    name: 'entry',
    enforce: 'post',
    config: () => ({
      environments: {
        client: {
          build: {
            minify: false,
            write: false,
            rolldownOptions: { input: { main: path.join(root, 'src/entry.ts') } },
          },
        },
      },
    }),
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle))
        if (output.type === 'chunk') chunks.set(output.fileName, output)
    },
  }
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [rari({ projectRoot: root, proxy: false, router: false }), entry],
  })
  await builder.build(builder.environments.client)

  const loaded = new Set([...chunks].filter(([, chunk]) => chunk.isEntry).map(([file]) => file))
  for (const file of loaded) for (const next of chunks.get(file)?.imports ?? []) loaded.add(next)
  return [...loaded].map(file => chunks.get(file)?.code ?? '').join('\n')
}

describe('rari/image in the browser build', () => {
  it('stays out of the files every page loads', async () => {
    write(
      'src/entry.ts',
      `'use client'
import '../node_modules/rari/dist/router.mjs'
globalThis.image = () => import('../node_modules/rari/dist/image.mjs')
`,
    )

    const loaded = await filesLoadedUpFront()

    expect(loaded).toContain('router code')
    expect(loaded).not.toContain('image code')
  })
})
