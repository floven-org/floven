import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import vectors from '../clients/smoke/vectors.json'
import { defineChannel, prop } from '../src/channel.js'
import { resolveConfig } from '../src/config.js'
import { createFloven } from '../src/http/index.js'
import { analytics, count, events } from '../src/metrics/index.js'
import { ddl } from '../src/schema/index.js'
import { createStore } from '../src/store.js'

const url = process.env.FLOVEN_TEST_CLICKHOUSE_URL
const channel = defineChannel('search', {
  retention: '7d',
  events: { search_completed: { hasResults: prop.boolean(), count: prop.int({ min: 0, max: 10 }) } },
  delivery: { flushIntervalMs: 5 },
})

async function batch() {
  const dir = process.env.FLOVEN_NATIVE_VECTORS
  if (dir) {
    const files = await Promise.all(['swift', 'kotlin'].map(async name =>
      JSON.parse(await readFile(join(dir, name + '.json'), 'utf8')) as typeof vectors.current[],
    ))

    return files.flat()
  }
  const occurredAt = new Date(Date.now() - 1000).toISOString()

  return [crypto.randomUUID(), '019b0700-0000-7123-8abc-000000000001', 'app_ID-1']
    .map(id => ({ ...vectors.current, id, occurredAt }))
}

test('both UUID versions and application IDs survive contract validation', async () => {
  const input = await batch()
  expect(new Set(input.map(e => e.id)).size).toBe(input.length)

  for (const item of input) {
    const parsed = await channel.parse(item, new Date())
    expect(parsed.id).toBe(item.id)
    expect(parsed.occurredAt).toBe(item.occurredAt)
  }
})

test.skipIf(!url)('mixed native IDs survive HTTP replay and split delivery under FINAL', async () => {
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(new URL(url!).hostname)) {
    throw new Error('loopback only')
  }
  const input = await batch()
  const database = 'floven_identity_' + crypto.randomUUID().replaceAll('-', '')
  const config = { database, clickhouse: url!, channels: [channel.public('/events', { acknowledgement: 'written' })] }
  const binding = resolveConfig(config)[0]!
  const store = createStore(binding)
  const app = createFloven(config)
  const send = async (items: typeof input) => {
    const response = await app.fetch(new Request('http://localhost/events', {
      method: 'POST', body: JSON.stringify(items),
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ written: items.length })
  }

  try {
    await store.query('CREATE DATABASE ' + database)
    await store.query(ddl(binding))
    await send(input)
    await send(input)
    await send(input.slice(0, 1))
    await send(input.slice(1))
    const rows = await store.query(
      'SELECT event_id, toUnixTimestamp64Milli(occurred_at) FROM ' + database + '.search FINAL FORMAT TSV',
    )
    expect(rows.trim().split('\n').sort()).toEqual(
      input.map(e => e.id + '\t' + Date.parse(e.occurredAt)).sort(),
    )
    const metric = analytics(binding).query(count(events(channel).search_completed)).last('1d')
    expect((await metric.run(store))[0]?.value).toBe(input.length)
  } finally {
    await app.close()
    await store.query('DROP DATABASE IF EXISTS ' + database + ' SYNC')
    await store.close?.()
  }
}, 30000)
