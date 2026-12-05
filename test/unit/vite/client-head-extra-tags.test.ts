import {
  addClientHeadExtraTag,
  addMissingClientHeadExtraTags,
  buildClientHeadFromBundle,
  resetClientHeadExtras,
} from '@rari/vite/client-head'
import { afterEach, describe, expect, it } from 'vite-plus/test'

const PRELOAD =
  '<link rel="preload" href="/assets/example-7074eeb9.woff2" as="font" type="font/woff2" crossorigin />'
const HEAD =
  '<link rel="stylesheet" href="/assets/main.css" />\n<script type="module" src="/assets/main.js"></script>\n'

describe('client head extra tags', () => {
  afterEach(() => {
    resetClientHeadExtras()
  })

  it('adds tags registered after the head was written, before the existing tags', () => {
    expect(addMissingClientHeadExtraTags(HEAD, [PRELOAD])).toBe(`${PRELOAD}\n${HEAD}`)
  })

  it('returns null when the head already has every tag', () => {
    expect(addMissingClientHeadExtraTags(`${PRELOAD}\n${HEAD}`, [PRELOAD])).toBeNull()
    expect(addMissingClientHeadExtraTags(HEAD, [])).toBeNull()
  })

  it('only adds the missing tags', () => {
    const other =
      '<link rel="preload" href="/assets/other.woff" as="font" type="font/woff" crossorigin />'
    expect(addMissingClientHeadExtraTags(`${PRELOAD}\n${HEAD}`, [PRELOAD, other])).toBe(
      `${other}\n${PRELOAD}\n${HEAD}`,
    )
  })

  it('reads the registered tags by default', () => {
    addClientHeadExtraTag(PRELOAD)
    expect(addMissingClientHeadExtraTags(HEAD)).toBe(`${PRELOAD}\n${HEAD}`)
  })

  it('does not duplicate a tag already in a head built from the bundle', () => {
    addClientHeadExtraTag(PRELOAD)
    const head = buildClientHeadFromBundle({})
    expect(addMissingClientHeadExtraTags(head)).toBeNull()
  })
})
