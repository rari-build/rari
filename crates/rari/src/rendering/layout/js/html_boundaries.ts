const RARI_NON_CONTENT_TAGS = new Set(['script', 'style', 'link', 'meta', 'noscript'])

function rariCreateHtmlBoundaryTracker() {
  let htmlState = 'outside'
  let pendingTagText = ''
  let pendingClosePrefix = ''
  let pendingRawTextClose = ''
  let bodyOpened = false
  let bodyHasContent = false
  let endedAtTag = false

  function reset() {
    htmlState = 'outside'
    pendingTagText = ''
    pendingClosePrefix = ''
    pendingRawTextClose = ''
    bodyOpened = false
    bodyHasContent = false
    endedAtTag = false
  }

  function safeToInjectFlight() {
    return htmlState === 'outside' && bodyHasContent && endedAtTag
  }

  function prependPending(text: string): string {
    if (htmlState === 'in_tag' && pendingTagText) {
      const work = pendingTagText + text
      pendingTagText = ''
      return work
    }
    if ((htmlState === 'in_inline_script' || htmlState === 'in_raw_text') && pendingClosePrefix) {
      const work = pendingClosePrefix + text
      pendingClosePrefix = ''
      return work
    }
    return text
  }

  function processOutside(work: string, start: number): number | boolean {
    const openAt = work.indexOf('<', start)
    if (openAt === -1) {
      if (bodyOpened && !bodyHasContent && work.slice(start).trim() !== '') bodyHasContent = true
      return true
    }
    if (
      bodyOpened &&
      !bodyHasContent &&
      openAt > start &&
      work.slice(start, openAt).trim() !== ''
    ) {
      bodyHasContent = true
    }
    htmlState = 'in_tag'
    return openAt
  }

  function isWordChar(code: number): boolean {
    return (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 95
    )
  }

  function tagNameEnd(work: string, from: number): number {
    let end = from
    while (end < work.length && isWordChar(work.charCodeAt(end))) end++
    return end
  }

  function processInTag(work: string, start: number): number | boolean {
    const closeAt = work.indexOf('>', start)
    if (closeAt === -1) {
      pendingTagText = work.slice(start)
      return false
    }
    pendingTagText = ''
    const closing = work.charCodeAt(start + 1) === 47
    const nameStart = closing ? start + 2 : start + 1
    const nameEnd = Math.min(tagNameEnd(work, nameStart), closeAt)
    const name = nameEnd - nameStart <= 8 ? work.slice(nameStart, nameEnd).toLowerCase() : ''

    if (!closing && name === 'body') bodyOpened = true
    if (
      !closing &&
      (name === 'style' || name === 'title' || name === 'textarea' || name === 'xmp')
    ) {
      htmlState = 'in_raw_text'
      pendingRawTextClose = `</${name}>`
      return closeAt + 1
    }

    const isInlineScript =
      !closing &&
      work.slice(nameStart, nameStart + 6).toLowerCase() === 'script' &&
      !/\bsrc\s*=/.test(work.slice(start, closeAt + 1))
    if (bodyOpened && !bodyHasContent && !isInlineScript && !RARI_NON_CONTENT_TAGS.has(name)) {
      bodyHasContent = true
    }
    htmlState = isInlineScript ? 'in_inline_script' : 'outside'
    return closeAt + 1
  }

  function processRawText(work: string, lower: string, start: number): number | boolean {
    const closeTag = pendingRawTextClose
    const closeAt = lower.indexOf(closeTag, start)
    if (closeAt === -1) {
      const maxKeep = Math.max(closeTag.length - 1, 0)
      pendingClosePrefix = work.slice(Math.max(start, work.length - maxKeep))
      return false
    }
    htmlState = 'outside'
    pendingRawTextClose = ''
    pendingClosePrefix = ''
    return closeAt + closeTag.length
  }

  function processInlineScript(work: string, lower: string, start: number): number | boolean {
    const closeAt = lower.indexOf('</script>', start)
    if (closeAt === -1) {
      const maxKeep = '</script>'.length - 1
      pendingClosePrefix = work.slice(Math.max(start, work.length - maxKeep))
      return false
    }
    htmlState = 'outside'
    pendingClosePrefix = ''
    return closeAt + 9
  }

  function trackHtmlBoundaries(text: string) {
    const work = prependPending(text)
    if (work.length > 0) endedAtTag = work.charCodeAt(work.length - 1) === 62
    let i = 0
    let lower: string | null = null

    while (i < work.length) {
      let next: number | boolean
      switch (htmlState) {
        case 'outside':
          next = processOutside(work, i)
          break
        case 'in_tag':
          next = processInTag(work, i)
          break
        case 'in_raw_text':
          lower ??= work.toLowerCase()
          next = processRawText(work, lower, i)
          break
        case 'in_inline_script':
          lower ??= work.toLowerCase()
          next = processInlineScript(work, lower, i)
          break
        default:
          return htmlState === 'outside'
      }
      if (typeof next === 'boolean') return next
      i = next
    }

    return htmlState === 'outside'
  }

  return {
    reset,
    safeToInjectFlight,
    trackHtmlBoundaries,
    getState: () => htmlState,
  }
}
