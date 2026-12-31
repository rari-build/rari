function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment)
  } catch {
    return fragment
  }
}

export function hasFragmentTarget(fragment: string): boolean {
  return (
    document.getElementById(fragment) != null ||
    document.getElementById(decodeFragment(fragment)) != null
  )
}

export function followFragment(
  fragment: string,
  options: Readonly<{ replace?: boolean }> = {},
): void {
  const historyState: unknown = window.history.state
  const url = `${window.location.pathname}${window.location.search}#${fragment}`

  if (options.replace === true) window.location.replace(url)
  else window.location.assign(url)

  window.history.replaceState(historyState, '')
}
