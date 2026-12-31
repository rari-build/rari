import type { Plugin } from 'vite-plus'
import fs from 'node:fs'
import { toPosixPath } from '@/shared/utils/path'
import { resolvePluginPaths } from '@/shared/utils/vite-aliases'
import { cssLayerOrder, LAYOUT_CSS_PLACEHOLDER } from './css-layers'
import { resolveLayoutCssServerSkipSet } from './css-server-asset'

export function createLayoutCssPlugin(aliases: Readonly<Record<string, string>>): Plugin {
  let projectRoot = process.cwd()
  let clientOwnedCss: Set<string> | null = null

  const readClientOwnedCss = (): Set<string> =>
    new Set(
      [...resolveLayoutCssServerSkipSet(projectRoot, aliases)]
        .filter(file => fs.existsSync(file))
        .flatMap(file => [toPosixPath(file), toPosixPath(fs.realpathSync(file))]),
    )

  return {
    name: 'rari:layout-css',
    apply: 'build',
    applyToEnvironment: environment => environment.name === 'rsc',
    configResolved(config) {
      projectRoot = resolvePluginPaths(config).projectRoot
    },
    buildStart() {
      clientOwnedCss = null
    },
    transform: {
      filter: { id: { include: /\.css$/i, exclude: /\.module\.css$/i } },
      handler(code, id) {
        clientOwnedCss ??= readClientOwnedCss()
        if (!clientOwnedCss.has(id)) return null
        return { code: `${LAYOUT_CSS_PLACEHOLDER}\n${cssLayerOrder(code)}`, map: null }
      },
    },
  }
}
