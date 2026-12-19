import { createFloven } from '@floven/sdk/http'
import config from './floven.config'

const floven = createFloven(config)
const server = Bun.serve({
  port: 3221,
  fetch: (request, server) => floven.fetch(request, {
    clientAddress: server.requestIP(request)?.address,
  }),
})

async function shutdown() {
  const stopped = server.stop()
  await floven.close()
  await stopped
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
