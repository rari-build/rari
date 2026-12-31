import { spell } from './letters'

export function Logo({ count }: Readonly<{ count: number }>) {
  return <p data-testid="logo">{spell(count)}</p>
}
