import { defineConfig } from '@floven/sdk'
import { search } from './search'

export default defineConfig({
  apps: {
    shop: {
      target: 'local',
      clickhouse: process.env.SHOP_CLICKHOUSE_URL!,
      database: 'shop_events',
      channels: [
        search.public('/shop/events', {
          origins: ['https://shop.example.com'],
          rateLimit: 120,
        }),
      ],
    },
    reader: {
      target: 'local',
      clickhouse: process.env.READER_CLICKHOUSE_URL!,
      database: 'reader_events',
      channels: [
        search.public('/reader/events', {
          origins: ['https://reader.example.com'],
          rateLimit: 60,
        }),
      ],
    },
  },
})
