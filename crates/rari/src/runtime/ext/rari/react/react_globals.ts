import * as reactDomServer from 'ext:rari/react/vendor/react-dom-server-node.js'
import * as flightClient from 'ext:rari/react/vendor/react-server-dom-webpack-client.js'
import * as flightServer from 'ext:rari/react/vendor/react-server-dom-webpack-server.js'
import React from 'ext:rari/react/vendor/react.js'

g.React = React
g['~reactServer'] = reactDomServer
g['~flightClient'] = flightClient
g['~reactServerRenderer'] = flightServer
