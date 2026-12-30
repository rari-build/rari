import type { Metadata } from 'rari'
import type { ComponentType, SVGProps } from 'react'
import { container } from '@/lib/site/styles'
import { PageTransition } from '../page-transition'
import Cloudflare from './_components/Cloudflare'
import Namespace from './_components/Namespace'
import Neon from './_components/Neon'
import Sanity from './_components/Sanity'
import Sentry from './_components/Sentry'
import Socket from './_components/Socket'

const SPONSOR_URL = 'https://github.com/sponsors/skiniks'

function hexWithAlpha(color: string, alpha: string): string {
  return color.startsWith('#') && color.length === 7 ? `${color}${alpha}` : color
}

interface InfrastructurePartner {
  href: string
  label: string
  Icon: ComponentType<SVGProps<SVGSVGElement>>
  color: string
  secondaryColor?: string
  description: string
}

const infrastructurePartners: InfrastructurePartner[] = [
  {
    href: 'https://get.neon.com/KDQudHN',
    label: 'Neon - Serverless Postgres',
    Icon: Neon,
    color: '#34D59A',
    description: 'Serverless Postgres hosting',
  },
  {
    href: 'https://namespace.so',
    label: 'Namespace - High-Performance Cloud Infrastructure',
    Icon: Namespace,
    color: '#1C32FF',
    description: 'CI/CD runners & managed dev environments',
  },
  {
    href: 'https://cloudflare.com',
    label: 'Cloudflare - CDN & Infrastructure',
    Icon: Cloudflare,
    color: '#f48120',
    secondaryColor: '#faad3f',
    description: 'CDN, R2 storage & DDoS protection',
  },
  {
    href: 'https://sanity.io',
    label: 'Sanity - Content Platform',
    Icon: Sanity,
    color: '#F04939',
    secondaryColor: '#F37368',
    description: 'Content platform & CMS',
  },
  {
    href: 'https://sentry.io',
    label: 'Sentry - Error Monitoring',
    Icon: Sentry,
    color: '#362d59',
    description: 'Error monitoring & observability',
  },
  {
    href: 'https://socket.dev',
    label: 'Socket - Security Platform',
    Icon: Socket,
    color: '#ff00aa',
    secondaryColor: '#8c50ff',
    description: 'Supply chain security & monitoring',
  },
]

export default function PartnersPage() {
  return (
    <PageTransition>
      <div className="min-h-screen bg-canvas text-fg">
        <div className="relative overflow-hidden w-full flex items-center">
          <div className="absolute inset-0 bg-linear-to-b from-surface/30 via-transparent to-transparent" />
          <div className="absolute bottom-0 left-0 right-0 h-40 bg-linear-to-t from-canvas to-transparent pointer-events-none" />

          <div className={`relative ${container.marketing} pt-20 pb-8 w-full`}>
            <div className="text-center">
              <h1 className="text-4xl lg:text-6xl font-bold text-fg mb-6 max-w-3xl mx-auto leading-tight">
                Infrastructure{' '}
                <span className="text-transparent bg-clip-text bg-linear-to-r from-accent to-accent-hover">
                  partners
                </span>
              </h1>

              <p className="text-lg lg:text-xl text-fg-muted mb-12 max-w-3xl mx-auto leading-relaxed text-balance">
                These companies provide infrastructure and services that power rari's development.
                rari is free and open source, and you can support it on GitHub too.
              </p>

              <a
                href={SPONSOR_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center px-8 py-4 bg-linear-to-r from-accent to-accent-hover text-accent-fg rounded-lg font-semibold text-lg transition-transform duration-200 hover:scale-105"
              >
                Become a sponsor
              </a>
            </div>
          </div>
        </div>

        <div className={container.section}>
          <div className={container.marketing}>
            <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6">
              {infrastructurePartners.map(partner => {
                const { href, label, Icon, color, secondaryColor, description } = partner
                return (
                  <a
                    key={href}
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={label}
                    className="relative group h-full overflow-hidden rounded-xl p-px block w-full"
                  >
                    <div className="relative z-10 h-full bg-linear-to-br from-surface to-canvas border border-edge rounded-xl p-8 transition-all duration-300 group-hover:border-transparent">
                      <div
                        className="absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity duration-500 rounded-xl"
                        style={{
                          background:
                            secondaryColor != null && secondaryColor !== ''
                              ? `linear-gradient(to bottom right, ${hexWithAlpha(color, '1a')}, ${hexWithAlpha(secondaryColor, '0d')}, transparent)`
                              : `linear-gradient(to bottom right, ${hexWithAlpha(color, '1a')}, ${hexWithAlpha(color, '0d')}, transparent)`,
                        }}
                      ></div>
                      <div className="relative z-10 flex flex-col items-center justify-center text-center gap-4 min-h-30">
                        <div className="transform group-hover:scale-105 transition-transform duration-300 flex items-center justify-center">
                          <Icon
                            className={`text-fg ${label.includes('Sanity') ? 'h-8 w-auto' : 'h-10 w-auto'}`}
                          />
                        </div>
                        <p className="text-sm text-fg-muted group-hover:text-fg-muted transition-colors duration-300">
                          {description}
                        </p>
                      </div>
                    </div>
                  </a>
                )
              })}
            </div>
          </div>
        </div>
      </div>
    </PageTransition>
  )
}

export const metadata: Metadata = {
  title: 'Partners / rari',
  description: "The companies that provide infrastructure and services for rari's development.",
}
