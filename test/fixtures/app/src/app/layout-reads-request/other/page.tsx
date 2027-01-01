import { randomUUID } from 'node:crypto'

export default function OtherPage() {
  return <p data-testid="render-id">{`render=${randomUUID()};`}</p>
}
