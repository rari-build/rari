import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { METADATA_FORMS } from '@rari/router/build/metadata-forms'
import { describe, expect, it } from 'vite-plus/test'

describe('metadata forms', () => {
  it('matches the JSON the Rust metadata parser is tested against', () => {
    const jsonPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../crates/rari/src/server/document/metadata_forms.json',
    )
    const json: unknown = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))

    expect(json).toEqual(METADATA_FORMS)
  })
})
