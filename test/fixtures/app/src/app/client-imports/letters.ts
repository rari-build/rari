import { separator } from './separator'

export const letters = ['r', 'a', 'r', 'i']

export function spell(count: number): string {
  return letters.slice(0, count).join(separator)
}
