import { defineConfig } from '@floven/sdk'
import { createFloven } from '@floven/sdk/http'
import { product } from '../docs/examples/product'

const floven = createFloven(
  defineConfig({
    target: 'local',
    clickhouse: process.env.CLICKHOUSE_URL ?? 'http://127.0.0.1:8123',
    database: 'analytics',
    channels: [product.public('/v1/events')],
  }),
)

const server = Bun.serve({
  hostname: '127.0.0.1',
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
