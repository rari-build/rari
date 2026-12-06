import { loadFullReactVendors, loadRscReactVendors } from 'ext:rari/react/vendor_loaders.ts'
import 'ext:rari/react/vendor/react.js'
import 'ext:rari/react/vendor/react-dom-server-node.js'
import 'ext:rari/react/vendor/react-server-dom-webpack-client.js'
import 'ext:rari/react/vendor/react-server-dom-webpack-server.js'
import 'ext:rari/http/cookies.ts'
import 'ext:rari/http/headers.ts'
import 'ext:rari/cache/use_cache.ts'
import 'ext:rari/http/api_handler.ts'
import 'ext:rari/react/component_loader.ts'
import 'ext:rari/react/metadata_collector.ts'
import 'ext:rari/react/metadata_head.ts'
import 'ext:rari/rsc/rsc_modules.ts'

const rari = (g['~rari'] ??= {})

rari.loadFullReactVendors = loadFullReactVendors
rari.loadRscReactVendors = loadRscReactVendors

loadFullReactVendors()
