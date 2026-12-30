function notMocked(): never {
  throw new Error("Mock 'virtual:react-flight-client' in tests that read Flight responses")
}

export const createFromFetch = notMocked
export const createFromReadableStream = notMocked
export const createTemporaryReferenceSet = notMocked
export const encodeReply = notMocked
