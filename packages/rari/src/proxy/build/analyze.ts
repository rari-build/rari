import type { ProxyManifest, ProxyRule } from '@/proxy/http/types'
import { parseProxy } from './ast'
import { readConfigMatcher } from './config-matcher'
import { readsRequestData } from './request-data'
import { extractStaticRules } from './static-rules'

export interface ProxyAnalysis {
  readonly requiresRuntime: boolean
  readonly rules: readonly ProxyRule[]
  readonly matcher?: ProxyManifest['matcher']
  readonly dynamicLine?: number
}

export function analyzeProxySource(code: string): ProxyAnalysis {
  const program = parseProxy(code)
  if (program == null) return { requiresRuntime: true, rules: [] }

  const { matcher, forceRuntime } = readConfigMatcher(program)
  if (forceRuntime) return { requiresRuntime: true, rules: [] }

  const matcherField = matcher != null ? { matcher } : {}
  const result = extractStaticRules(program)
  if ('rules' in result) return { requiresRuntime: false, rules: result.rules, ...matcherField }

  return {
    requiresRuntime: true,
    rules: [],
    ...matcherField,
    dynamicLine: code.slice(0, result.dynamicAt).split('\n').length,
  }
}

export function getProxyRuntimeWarning(proxyFile: string, code: string): string | undefined {
  const { dynamicLine } = analyzeProxySource(code)
  if (dynamicLine == null || readsRequestData(code)) return undefined
  return `[rari] ${proxyFile} runs JavaScript on every request it matches, because of line ${dynamicLine}. A proxy that only redirects or rewrites exact paths, like \`pathname === '/old'\` or \`['/a', '/b'].includes(pathname)\`, becomes static rules that don't need it.`
}

export function buildProxyManifest(options: {
  readonly proxyFile: string
  readonly code: string
  readonly bundlePath?: string
  readonly generated?: string
}): ProxyManifest {
  const analysis = analyzeProxySource(options.code)
  const requiresRuntime = analysis.requiresRuntime

  return {
    proxyFile: options.proxyFile,
    enabled: true,
    generated: options.generated ?? new Date().toISOString(),
    rules: analysis.rules,
    requiresRuntime,
    ...(requiresRuntime && options.bundlePath != null && options.bundlePath !== ''
      ? { bundlePath: options.bundlePath }
      : {}),
    ...(analysis.matcher != null ? { matcher: analysis.matcher } : {}),
  }
}
