import process from 'node:process'

export const SUPPORTED_NODE_RANGE = '^24.21.0 || >=26.0.0'

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const PRERELEASE_PATTERN = /^[^+]*-/

type Version = readonly [major: number, minor: number, patch: number]

function isAtLeast(version: Version, prerelease: boolean, min: Version): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== min[i]) return version[i] > min[i]
  }
  return !prerelease
}

export function isSupportedNodeVersion(version: string): boolean {
  const match = VERSION_PATTERN.exec(version)
  if (!match) return false

  const parsed: Version = [Number(match[1]), Number(match[2]), Number(match[3])]
  const prerelease = PRERELEASE_PATTERN.test(version)

  if (parsed[0] === 24) return isAtLeast(parsed, prerelease, [24, 21, 0])
  return isAtLeast(parsed, prerelease, [26, 0, 0])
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
