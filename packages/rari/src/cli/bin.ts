#!/usr/bin/env node

import process from 'node:process'
import { getUnsupportedNodeVersionMessage } from './node-version'

const nodeVersionError = getUnsupportedNodeVersionMessage()
if (nodeVersionError != null) {
  console.error(nodeVersionError)
  process.exit(1)
}

const { runCli } = await import('./index')
await runCli()
