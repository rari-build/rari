;(function initFizzRenderer() {
  if (!g['~reactServer']?.renderToPipeableStream) {
    console.warn('[rari] Fizz renderer unavailable: react-dom/server vendor not loaded')
    throw new Error('Fizz renderer unavailable')
  }

  async function renderToHtmlFizz(element: unknown): Promise<string> {
    if (element === null || element === undefined) return ''
    if (typeof element === 'string' || typeof element === 'number') return String(element)
    if (typeof element === 'boolean') return ''

    try {
      const { source } = await rariRenderHtmlChunks(
        element,
        (error: unknown) => {
          console.error('[rari] Fizz render error:', error)
        },
        true,
      )

      return new TextDecoder().decode(await readChunksToUint8Array(source))
    } catch (error) {
      console.error('[rari] Fizz render failed:', error)
      return ''
    }
  }

  g.renderToHtmlFizz = renderToHtmlFizz
})()
