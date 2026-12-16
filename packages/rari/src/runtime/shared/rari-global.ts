import type { ComponentInfo, GlobalWithRari, RariGlobalBag } from './types'

export type { RariGlobalBag }

export function getRariGlobalRoot(): GlobalWithRari {
  const root: unknown = globalThis
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return root as GlobalWithRari
}

export function getRariGlobal(): RariGlobalBag {
  const root = getRariGlobalRoot()
  let bag = root['~rari']
  if (bag == null) {
    bag = {}
    root['~rari'] = bag
  }

  return bag
}

export function getClientComponents(): Record<string, ComponentInfo> {
  const root = getRariGlobalRoot()
  root['~clientComponents'] ??= {}
  return root['~clientComponents']
}
