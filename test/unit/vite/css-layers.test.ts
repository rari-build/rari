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
    [
      'layers inside media queries',
      '@media print { @layer a {} } @layer b {}',
      '@media print{@layer a;}@layer b;',
    ],
    [
      'a layer declared for print and then for everything',
      '@media print { @layer a; } @layer b; @layer a;',
      '@media print{@layer a;}@layer b, a;',
    ],
    [
      'a conditional layer that is already declared',
      '@layer a; @media print { @layer a {} @layer b {} }',
      '@layer a;@media print{@layer b;}',
    ],
    [
      'nested conditions',
      '/* x */ @supports (display: grid) { .p {} @media print { @layer a { @layer b; } } }',
      '@supports (display: grid){@media print{@layer a, a.b;}}',
    ],
    [
      'conditions inside a layer',
      '@layer a { @media print { @layer x; } @layer y; }',
      '@layer a;@media print{@layer a.x;}@layer a.y;',
    ],
    ['layers nested in style rules', '.p { @layer a { top: 0 } } @layer b;', '@layer a, b;'],
    [
      'nested layers',
      '@layer a { @layer x, y; .p {} @layer z {} } @layer b;',
      '@layer a, a.x, a.y, a.z, b;',
    ],
    ['unnamed layers', '@layer { @layer hidden {} } @layer a;', '@layer a;'],
    [
      'layered imports',
      '@import url("https://x.test/a;b.css") layer(first) print; @layer a;',
      '@media print{@layer first;}@layer a;',
    ],
    [
      'unconditional layered imports',
      '@import "x.css" layer(first); @layer a;',
      '@layer first, a;',
    ],
    [
      'layered imports with a supports condition',
      '@import "x.css" layer(a) supports((display: grid) and (gap: 1px)) screen and (width > 1px);',
      '@supports ((display: grid) and (gap: 1px)){@media screen and (width > 1px){@layer a;}}',
    ],
    ['a statement that ends with the file', '@layer a; @layer b, c', '@layer a, b, c;'],
    [
      'statements that end with their block',
      '@media print { @layer a } @layer b { @layer c }',
      '@media print{@layer a;}@layer b, b.c;',
    ],
    ['semicolons in comments', '@layer a /* ; { */, b;', '@layer a, b;'],
    [
      'deeply nested supports conditions',
      '@import "https://x.test/a.css" layer(a) supports(selector(:is(:not(.x))));',
      '@supports (selector(:is(:not(.x)))){@layer a;}',
    ],
    [
      'semicolons in supports conditions',
      '@import "https://x.test/a.css" layer(a) supports(font-family: "a;b") print; @layer b;',
      '@supports (font-family: "a;b"){@media print{@layer a;}}@layer b;',
    ],
    [
      'brackets in supports strings',
      '@import "x.css" layer(a) supports(content: ")\\"(") print;',
      '@supports (content: ")\\"("){@media print{@layer a;}}',
    ],
    ['brackets in import addresses', '@import url("a)b.css") layer(a); @layer b;', '@layer a, b;'],
    ['escapes in import addresses', '@import url(a\\)b.css) layer(a);', '@layer a;'],
    ['escaped quotes in import addresses', '@import "a\\"b.css" layer(a);', '@layer a;'],
    ['comments between import parts', '@import/* ; */"x.css"/* " */layer(a)/**/;', '@layer a;'],
    [
      'comment markers in import addresses',
      '@import "a/*b.css" layer(a); @layer b;',
      '@layer a, b;',
    ],
    ['imports that end with the file', '@import "x.css" layer(a) print', '@media print{@layer a;}'],
    [
      'imports without a named layer',
      '@import "a.css" layer; @import "b.css" print; @layer a;',
      '@layer a;',
    ],
    ['comments', '/* @layer no; */ @layer a /* , no */, b;', '@layer a, b;'],
    ['escaped commas in names', '@layer a\\,b { .x {} } @layer c;', '@layer a\\,b, c;'],
    ['hex escapes in names', '@layer a\\2c b, c;', '@layer a\\2c b, c;'],
    [
      'escaped braces and semicolons in names',
      '@layer a\\{b\\;c {} @layer d;',
      '@layer a\\{b\\;c, d;',
    ],
    ['escaped names in imports', '@import "x.css" layer(a\\)b); @layer c;', '@layer a\\)b, c;'],
    ['strings', '.x { content: "@layer no; {" } @layer a;', '@layer a;'],
    ['urls', '.x { background: url(data:x;{) } @layer a;', '@layer a;'],
    ['escaped braces in selectors', '.\\{x { top: 0 } @layer a { @layer b; }', '@layer a, a.b;'],
  ])('reads %s', (_, css, expected) => {
    expect(cssLayerOrder(css)).toBe(expected)
  })
})

describe('cssLayerOrder on broken css', () => {
  it.each([
    ['an unterminated comment', '/*'],
    ['a trailing escape', '\\'],
  ])('stays fast when many comments precede %s', (_, ending) => {
    const css = `@layer ${'/**/'.repeat(26)}${ending}`
    const start = performance.now()
    cssLayerOrder(css)
    expect(performance.now() - start).toBeLessThan(200)
  })
})

describe('layer use', () => {
  it('counts named, unnamed and imported layers', () => {
    expect(usesCssLayers('@layer { .x {} }')).toBe(true)
    expect(usesCssLayers('@import "a.css" layer;')).toBe(true)
    expect(usesCssLayers('@import url("a;b.css") layer(a);')).toBe(true)
    expect(usesCssLayers('.layer { color: red }')).toBe(false)
  })

  it('separates bare layer orders from styles', () => {
    expect(isOnlyCssLayerOrder('@layer a,b\n')).toBe(true)
    expect(isOnlyCssLayerOrder('@layer a\\;b\\,c;')).toBe(true)
    expect(isOnlyCssLayerOrder('@media print{@layer a}')).toBe(true)
    expect(isOnlyCssLayerOrder('@layer a,b;.x{top:0}')).toBe(false)
    expect(isOnlyCssLayerOrder('@layer a{.x{top:0}}')).toBe(false)
    expect(isOnlyCssLayerOrder('@supports (a:b){@media print{@layer a;}}@layer b;')).toBe(true)
    expect(isOnlyCssLayerOrder('@media print{@layer a;.x{top:0}}')).toBe(false)
  })
})
