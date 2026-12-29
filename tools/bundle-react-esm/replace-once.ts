export function replaceOnce(source: string, from: string, to: string, context: string): string {
  const count = source.split(from).length - 1
  if (count !== 1) {
    throw new Error(
      `Failed to patch the React build: expected one match for ${context}, found ${count}. ` +
        `The React sources likely changed shape after a version bump; ` +
        `update the anchors in tools/bundle-react-esm.`,
    )
  }
  return source.replace(from, () => to)
}
