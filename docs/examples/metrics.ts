import { defineConfig } from '@floven/sdk'
import { avg, count, events, ratio, sum } from '@floven/sdk/metrics'
import { blocks } from './blocks'

const e = events(blocks)

export default defineConfig({
  target: 'local',
  clickhouse: process.env.CLICKHOUSE_URL!,
  database: 'analytics',
  channels: [blocks.public('/v1/blocks')],
  metrics: {
    totalVisibleMs: sum(e.viewed, 'ms'),
    meanSpanMs: avg(e.viewed, 'ms'),
    clicksPerImpression: ratio(count(e.clicked), count(e.seen)),
    clicksPerSpan: ratio(count(e.clicked), count(e.viewed)),
  },
})
