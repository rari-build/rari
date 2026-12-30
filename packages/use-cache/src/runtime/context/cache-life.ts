export interface CacheLifeProfile {
  readonly stale?: number
  readonly revalidate?: number
  readonly expire?: number
}

export type CacheLifeProfileName =
  | 'default'
  | 'seconds'
  | 'minutes'
  | 'hours'
  | 'days'
  | 'weeks'
  | 'max'

const DEFAULT_PROFILE: Required<Pick<CacheLifeProfile, 'stale' | 'revalidate'>> & {
  expire?: number
} = {
  stale: 300,
  revalidate: 900,
  expire: undefined,
}

export const CACHE_LIFE_PROFILES: Record<CacheLifeProfileName, CacheLifeProfile> = {
  default: DEFAULT_PROFILE,
  seconds: { stale: 30, revalidate: 1, expire: 60 },
  minutes: { stale: 300, revalidate: 60, expire: 3600 },
  hours: { stale: 300, revalidate: 3600, expire: 86_400 },
  days: { stale: 300, revalidate: 86_400, expire: 604_800 },
  weeks: { stale: 300, revalidate: 604_800, expire: 2_592_000 },
  max: { stale: 300, revalidate: 2_592_000, expire: 31_536_000 },
}

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60
const ONE_YEAR_MS = ONE_YEAR_SECONDS * 1000

/** `Infinity` can't be stored as JSON. */
function atMostOneYear(seconds: number): number {
  return Math.min(seconds, ONE_YEAR_SECONDS)
}

function resolveProfile(profile: CacheLifeProfileName | CacheLifeProfile): CacheLifeProfile {
  if (typeof profile === 'string' && !Object.hasOwn(CACHE_LIFE_PROFILES, profile))
    throw new Error(`[rari] cacheLife: there is no profile named "${profile}".`)

  const given = typeof profile === 'string' ? CACHE_LIFE_PROFILES[profile] : profile
  const expire = given.expire ?? DEFAULT_PROFILE.expire
  return {
    stale: atMostOneYear(given.stale ?? DEFAULT_PROFILE.stale),
    revalidate: atMostOneYear(given.revalidate ?? DEFAULT_PROFILE.revalidate),
    ...(expire === undefined ? {} : { expire: atMostOneYear(expire) }),
  }
}

/** How long a value may be served at all. Zero means it can't be stored. */
export function cacheLifeToTtlMs({ revalidate, expire }: CacheLifeProfile): number {
  if (revalidate !== undefined && revalidate <= 0) return 0
  if (expire === undefined) return ONE_YEAR_MS
  return Math.min(Math.max(expire, 0) * 1000, ONE_YEAR_MS)
}

/** When a value is due to be refreshed in the background. */
export function cacheLifeToFreshUntil({ revalidate }: CacheLifeProfile, now: number): number {
  return now + Math.min((revalidate ?? DEFAULT_PROFILE.revalidate) * 1000, ONE_YEAR_MS)
}

/** When computing a stored value started, which is when its lifetime did. */
export function cacheLifeToStartedAt(profile: CacheLifeProfile, freshUntil: number): number {
  return freshUntil - cacheLifeToFreshUntil(profile, 0)
}

/** What is left at some time of a lifetime that started earlier. */
export function remainingCacheLife(
  profile: CacheLifeProfile,
  startedAt: number,
  at: number,
): CacheLifeProfile {
  const age = (at - startedAt) / 1000
  if (!Number.isFinite(age) || age <= 0) return profile

  const { stale, revalidate = DEFAULT_PROFILE.revalidate, expire } = profile
  return {
    stale,
    revalidate: Math.max(revalidate - age, 0),
    ...(expire === undefined ? {} : { expire: Math.max(expire - age, 0) }),
  }
}

function shortest(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  return b === undefined ? a : Math.min(a, b)
}

export function shortestCacheLife(
  a: CacheLifeProfile | undefined,
  b: CacheLifeProfile,
): CacheLifeProfile {
  if (!a) return b
  const expire = shortest(a.expire, b.expire)
  return {
    stale: shortest(a.stale, b.stale),
    revalidate: shortest(a.revalidate, b.revalidate),
    ...(expire === undefined ? {} : { expire }),
  }
}

/** A lifetime the function set wins. Otherwise the functions it called can shorten the default. */
export function effectiveCacheLife(
  own: CacheLifeProfile | undefined,
  inner: CacheLifeProfile | undefined,
): CacheLifeProfile {
  return own ?? shortestCacheLife(inner, normalizeCacheLife('default'))
}

export function normalizeCacheLife(
  profile: CacheLifeProfileName | CacheLifeProfile,
): CacheLifeProfile {
  if (
    typeof profile === 'object' &&
    profile.revalidate !== undefined &&
    profile.expire !== undefined &&
    profile.expire > 0 &&
    profile.revalidate > 0 &&
    profile.expire <= profile.revalidate
  ) {
    throw new Error('[rari] cacheLife: expire must be longer than revalidate when both are set.')
  }

  return resolveProfile(profile)
}
