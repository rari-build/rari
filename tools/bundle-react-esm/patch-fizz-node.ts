const BYTE_LENGTH = '? Buffer.byteLength(chunk, "utf8")'
const BYTE_LENGTH_REPLACEMENT = '? util.byteLengthUtf8(chunk)'

const SMALL_CHUNK_COPY = `        currentView.set(chunk, writtenBytes),
        (writtenBytes += chunk.byteLength),`
const SMALL_CHUNK_COPY_REPLACEMENT = `        16 >= chunk.byteLength
          ? (writtenBytes = copySmallChunk(chunk, currentView, writtenBytes))
          : (currentView.set(chunk, writtenBytes),
            (writtenBytes += chunk.byteLength)),`

const COPY_SMALL_CHUNK = `
function copySmallChunk(chunk, view, offset) {
  for (var i = 0, n = chunk.length; i < n; i++) view[offset++] = chunk[i];
  return offset;
}
`

function replaceOnce(source: string, from: string, to: string, context: string): string {
  const count = source.split(from).length - 1
  if (count !== 1) {
    throw new Error(
      `Failed to patch react-dom-server Node build: expected one match for ${context}, found ${count}. ` +
        `The react-dom sources likely changed shape after a version bump; ` +
        `update the anchors in tools/bundle-react-esm/patch-fizz-node.ts.`,
    )
  }
  return source.replace(from, () => to)
}

export function patchFizzNodeForRari(source: string): string {
  let patched = replaceOnce(source, BYTE_LENGTH, BYTE_LENGTH_REPLACEMENT, 'byteLengthOfChunk')
  patched = replaceOnce(patched, SMALL_CHUNK_COPY, SMALL_CHUNK_COPY_REPLACEMENT, 'writeChunk')
  return patched + COPY_SMALL_CHUNK
}
