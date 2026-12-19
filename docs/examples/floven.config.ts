import { defineConfig } from 'floven'
import { product } from './product'

export default defineConfig({
  target: 'local',
  clickhouse: process.env.CLICKHOUSE_URL!,
  database: 'analytics',
  channels: [
    product.public('/v1/events', {
      rateLimit: 120,
    }),
  ],
})
