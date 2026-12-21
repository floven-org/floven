import { defineChannel, defineConfig, prop } from '@floven/sdk'
import { events, retention } from '@floven/sdk/metrics'

const activity = defineChannel('activity', {
  retention: '14d',
  events: { opened: { member: prop.token('[a-z0-9]+') } },
})
const { opened } = events(activity)

export default defineConfig({
  clickhouse: 'http://127.0.0.1:8123',
  database: 'analytics',
  channels: [activity],
  metrics: { returns: retention(opened, opened, { by: 'member', after: '30d' }) },
})
