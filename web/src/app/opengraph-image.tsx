import { generateOGImage } from '@/lib/site/og-image'

export default function Image() {
  return generateOGImage({
    title: 'Runtime Accelerated Rendering Infrastructure',
    description: 'A React framework on Rust + V8 instead of Node',
    logoSize: 'large',
  })
}
