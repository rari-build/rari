import process from 'node:process'

export const SUPPORTED_NODE_RANGE = '^24.21.0 || >=26.0.0'

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.\d+$/

export function isSupportedNodeVersion(version: string): boolean {
  const match = VERSION_PATTERN.exec(version)
  if (!match) return false

  const major = Number(match[1])
  const minor = Number(match[2])

  if (major === 24) return minor >= 21
  return major >= 26
}

export function getUnsupportedNodeVersionMessage(
  version: string = process.versions.node,
): string | null {
  if (isSupportedNodeVersion(version)) return null

  return (
    `rari requires Node ${SUPPORTED_NODE_RANGE} (found ${version}). ` +
    'Your package manager may also have skipped the rari platform binary, ' +
    'because it only installs on supported Node versions. ' +
    'Upgrade Node, then reinstall your dependencies.'
  )
}
