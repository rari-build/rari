import { cssLayerOrder, isOnlyCssLayerOrder, usesCssLayers } from '@rari/vite/server/css-layers'
import { describe, expect, it } from 'vite-plus/test'

describe('cssLayerOrder', () => {
  it.each([
    ['no layers', '.a { color: red }', ''],
    [
      'statements and blocks',
      '@layer a, b; @layer c { .x { top: 0 } } @layer a {}',
      '@layer a, b, c;',
    ],
    ['minified css', '@layer a{.x{top:0}}@layer b;', '@layer a, b;'],
    ['layers inside media queries', '@media print { @layer a {} } @layer b {}', '@layer a, b;'],
    [
      'nested layers',
      '@layer a { @layer x, y; .p {} @layer z {} } @layer b;',
      '@layer a, a.x, a.y, a.z, b;',
    ],
    ['unnamed layers', '@layer { @layer hidden {} } @layer a;', '@layer a;'],
    [
      'layered imports',
      '@import url("https://x.test/a;b.css") layer(first) print; @layer a;',
      '@layer first, a;',
    ],
    ['comments', '/* @layer no; */ @layer a /* , no */, b;', '@layer a, b;'],
    ['strings', '.x { content: "@layer no; {" } @layer a;', '@layer a;'],
    ['urls', '.x { background: url(data:x;{) } @layer a;', '@layer a;'],
    ['escaped braces in selectors', '.\\{x { top: 0 } @layer a { @layer b; }', '@layer a, a.b;'],
  ])('reads %s', (_, css, expected) => {
    expect(cssLayerOrder(css)).toBe(expected)
  })
})

describe('layer use', () => {
  it('counts named, unnamed and imported layers', () => {
    expect(usesCssLayers('@layer { .x {} }')).toBe(true)
    expect(usesCssLayers('@import "a.css" layer;')).toBe(true)
    expect(usesCssLayers('.layer { color: red }')).toBe(false)
  })

  it('separates bare layer orders from styles', () => {
    expect(isOnlyCssLayerOrder('@layer a,b\n')).toBe(true)
    expect(isOnlyCssLayerOrder('@layer a,b;.x{top:0}')).toBe(false)
    expect(isOnlyCssLayerOrder('@layer a{.x{top:0}}')).toBe(false)
  })
})
