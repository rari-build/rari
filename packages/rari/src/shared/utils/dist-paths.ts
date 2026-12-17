import path from 'node:path'

export const DEFAULT_CLIENT_OUT_DIR = 'dist/client'
export const DEFAULT_DIST_ROOT = 'dist'

export function resolveAbsoluteOutDir(projectRoot: string, outDir: string): string {
  return path.isAbsolute(outDir) ? outDir : path.resolve(projectRoot, outDir)
}

export function resolveDistRoot(projectRoot: string): string {
  return path.resolve(projectRoot, DEFAULT_DIST_ROOT)
}

export function resolveClientOutDir(projectRoot: string): string {
  return path.resolve(projectRoot, DEFAULT_CLIENT_OUT_DIR)
}

export function assertSupportedOutDir(projectRoot: string, outDir: string): void {
  if (path.resolve(projectRoot, outDir) === resolveClientOutDir(projectRoot)) return
  throw new Error(
    `[rari] \`build.outDir\` must be '${DEFAULT_CLIENT_OUT_DIR}', but it is set to '${outDir}'. The rari server loads its files from '${DEFAULT_DIST_ROOT}/', so remove \`build.outDir\` from your Vite config.`,
  )
}
