const BYTE_LENGTH = 'Buffer.byteLength(chunk, "utf8")'
const BYTE_LENGTH_REPLACEMENT = 'chunk.length'

const PRECOMPUTED_CHUNK = 'return textEncoder.encode(content);'
const PRECOMPUTED_CHUNK_REPLACEMENT = 'return content;'

const WRITE_CHUNK = `function writeChunk(destination, chunk) {
`
// Fizz writes many tiny strings per page. Copy short ASCII strings in JavaScript; encode only
// the rest. The shared buffer is reset before each flush, preventing failed-write bytes from
// reaching another response.
const WRITE_CHUNK_REPLACEMENT = `var textBytes = new Uint8Array(65536);
function writeChunk(destination, chunk) {
  if ("string" !== typeof chunk) {
    flushText(destination);
    writeToDestination(destination, chunk);
    return;
  }
  var length = chunk.length;
  if (writtenBytes + 3 * length > textBytes.length) {
    flushText(destination);
    if (3 * length > textBytes.length) {
      writeToDestination(destination, chunk);
      return;
    }
  }
  if (64 >= length) {
    var i = 0;
    for (; i < length; i++) {
      var code = chunk.charCodeAt(i);
      if (127 < code) break;
      textBytes[writtenBytes + i] = code;
    }
    if (i === length) {
      writtenBytes += length;
      return;
    }
  }
  writtenBytes += textEncoder.encodeInto(chunk, textBytes.subarray(writtenBytes)).written;
  return;
`

const COMPLETE_WRITING = `function completeWriting(destination) {
`
const COMPLETE_WRITING_REPLACEMENT = `function flushText(destination) {
  if (0 === writtenBytes) return;
  var bytes = textBytes.slice(0, writtenBytes);
  writtenBytes = 0;
  writeToDestination(destination, bytes);
}
function completeWriting(destination) {
  flushText(destination);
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
  const replacements = [
    [BYTE_LENGTH, BYTE_LENGTH_REPLACEMENT, 'byteLengthOfChunk'],
    [PRECOMPUTED_CHUNK, PRECOMPUTED_CHUNK_REPLACEMENT, 'stringToPrecomputedChunk'],
    [WRITE_CHUNK, WRITE_CHUNK_REPLACEMENT, 'writeChunk'],
    [COMPLETE_WRITING, COMPLETE_WRITING_REPLACEMENT, 'completeWriting'],
  ] as const

  return replacements.reduce(
    (patched, [from, to, context]) => replaceOnce(patched, from, to, context),
    source,
  )
}
