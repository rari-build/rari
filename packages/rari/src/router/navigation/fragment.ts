function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment)
  } catch {
    return fragment
  }
}

function hasNamedAnchor(name: string): boolean {
  return [...document.getElementsByName(name)].some(element => element.tagName === 'A')
}

export function hasFragmentTarget(fragment: string): boolean {
  return [fragment, decodeFragment(fragment)].some(
    name => document.getElementById(name) != null || hasNamedAnchor(name),
  )
}

export function followFragment(
  fragment: string,
  options: Readonly<{ replace?: boolean }> = {},
): void {
  const historyState: unknown = window.history.state
  const [page] = window.location.href.split('#', 1)
  const url = `${page}#${fragment}`

  if (options.replace === true) window.location.replace(url)
  else window.location.assign(url)

  window.history.replaceState(historyState, '')
}
