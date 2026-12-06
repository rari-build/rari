import {
  createClientModuleProxy as createClientModuleProxyBase,
  registerClientReference as registerClientReferenceBase,
  registerServerReference,
} from 'react-server-dom-webpack/server'

export { registerServerReference }

export const createClientModuleProxy = createClientModuleProxyBase

export function registerClientReference<T>(clientReference: T, id: string, exportName: string): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion registerClientReferenceBase widens the client reference type
  return registerClientReferenceBase(clientReference ?? (() => {}), id, exportName) as T
}
