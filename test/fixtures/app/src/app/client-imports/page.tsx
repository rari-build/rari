import { Header } from './header'
import { letters } from './letters'

export default function ClientImportsPage() {
  return (
    <>
      <Header />
      <p data-testid="server-letters">{letters.length} letters</p>
    </>
  )
}
