import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import {
  findImageConfigPath,
  readDefaultPackageTarget,
  resolveViteBuildPackageRoot,
} from '../../packages/rari/src/cli/build-target'

describe('cli build target resolution', () => {
  it('reads string and per-command defaultPackage targets', () => {
    expect(readDefaultPackageTarget(`export default { defaultPackage: './frontend' }`)).toBe(
      './frontend',
    )
    expect(
      readDefaultPackageTarget(
        `export default { defaultPackage: { dev: './apps/web', build: './frontend' } }`,
        'build',
      ),
    ).toBe('./frontend')
    expect(
      readDefaultPackageTarget(
        `export default { defaultPackage: { dev: './apps/web', build: './frontend' } }`,
        'dev',
      ),
    ).toBe('./apps/web')
  })

  it('finds image.json beside dist/client under dist/server', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rari-cli-env-out-'))
    const clientOutDir = path.join(root, 'dist', 'client')
    const serverDir = path.join(root, 'dist', 'server')
    fs.mkdirSync(clientOutDir, { recursive: true })
    fs.mkdirSync(serverDir, { recursive: true })
    fs.writeFileSync(
      path.join(root, 'vite.config.ts'),
      `export default { build: { outDir: 'dist/client' } }\n`,
    )
    fs.writeFileSync(
      path.join(serverDir, 'image.json'),
      JSON.stringify({ assetsDir: 'assets', outDir: 'dist/client' }),
    )

    try {
      const imageConfigPath = findImageConfigPath(root)
      expect(imageConfigPath).toBe(path.join(serverDir, 'image.json'))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('finds image.json under defaultPackage ./frontend with dist/client', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rari-cli-default-package-'))
    const frontend = path.join(root, 'frontend')
    const clientOutDir = path.join(frontend, 'dist', 'client')
    const serverDir = path.join(frontend, 'dist', 'server')
    fs.mkdirSync(clientOutDir, { recursive: true })
    fs.mkdirSync(serverDir, { recursive: true })
    fs.writeFileSync(
      path.join(root, 'vite.config.ts'),
      `export default { defaultPackage: './frontend' }\n`,
    )
    fs.writeFileSync(
      path.join(frontend, 'vite.config.ts'),
      `export default { build: { outDir: 'dist/client' } }\n`,
    )
    fs.writeFileSync(
      path.join(serverDir, 'image.json'),
      JSON.stringify({ assetsDir: 'assets', outDir: 'dist/client' }),
    )

    try {
      const packageRoot = resolveViteBuildPackageRoot(root, 'vp')
      expect(packageRoot).toBe(frontend)

      const imageConfigPath = findImageConfigPath(packageRoot)
      expect(imageConfigPath).toBe(path.join(serverDir, 'image.json'))

      expect(resolveViteBuildPackageRoot(root, 'vite')).toBe(root)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('finds image.json under a nested Vite root', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rari-cli-vite-root-'))
    const frontend = path.join(repo, 'frontend')
    const clientOutDir = path.join(frontend, 'dist', 'client')
    const serverDir = path.join(frontend, 'dist', 'server')
    fs.mkdirSync(clientOutDir, { recursive: true })
    fs.mkdirSync(serverDir, { recursive: true })
    fs.writeFileSync(
      path.join(repo, 'vite.config.ts'),
      `export default { root: 'frontend', build: { outDir: 'dist/client' } }\n`,
    )
    fs.writeFileSync(
      path.join(serverDir, 'image.json'),
      JSON.stringify({ assetsDir: 'assets', outDir: 'dist/client' }),
    )

    try {
      const imageConfigPath = findImageConfigPath(repo)
      expect(imageConfigPath).toBe(path.join(serverDir, 'image.json'))
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
    }
  })
})
