import { cache } from 'react'

export const renderTrace = cache(() => new Set<string>())
