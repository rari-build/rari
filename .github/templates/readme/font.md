# @rari/font

> Self-hosted local and Google fonts for [rari](https://github.com/rari-build/rari)

Fonts are copied or downloaded at build time, served from your own domain, and given size-adjusted fallbacks so text doesn't shift while they load. Nothing is requested from Google at runtime.

## Installation

```bash
npm install @rari/font
```

No configuration is needed: the rari Vite plugin detects `@rari/font` and registers its font handling.

## Usage

### Google Fonts

```tsx
import type { LayoutProps } from 'rari'
import { Inter } from '@rari/font/google'

const inter = Inter({ subsets: ['latin'], weight: ['400', '700'] })

export default function RootLayout({ children }: LayoutProps) {
  return (
    <html lang="en" className={inter.className}>
      <body>{children}</body>
    </html>
  )
}
```

### Local fonts

```ts
import localFont from '@rari/font/local'

export const brand = localFont({
  src: [
    { path: './fonts/Brand-Regular.woff2', weight: '400' },
    { path: './fonts/Brand-Bold.woff2', weight: '700' },
  ],
  variable: '--font-brand',
})
```

Each call returns a `className`, a `style` object for inline styles, and, when you pass `variable`, a class that defines that CSS custom property. Options must be a static object literal, because they're read at build time.

## Links

- **Documentation:** [rari.build/docs/getting-started/fonts](https://rari.build/docs/getting-started/fonts)
- **GitHub:** [github.com/rari-build/rari](https://github.com/rari-build/rari)
- **Discord:** [Join our community](https://discord.gg/GSh2Ak3b8Q)

## License

MIT License - see [LICENSE](https://github.com/rari-build/rari/blob/main/LICENSE) for details.
