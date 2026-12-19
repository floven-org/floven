import { expect, test } from 'bun:test'
import * as v from 'valibot'
import { z } from 'zod'
import { defineChannel, prepareRow, prop } from '../src/channel.js'
import { resolveConfig } from '../src/config.js'
import type { AppConfig, Binding } from '../src/model.js'

const search = defineChannel('search', {
  retention: '30d',
  events: {
    completed: { hasResults: prop.boolean(), origin: prop.enum(['web', 'ios']) },
  },
})

const now = new Date('2026-12-18T09:00:00.000Z')
const event = {
  id: 'abc',
  occurredAt: now.toISOString(),
  event: 'completed',
  properties: { hasResults: false, origin: 'web' },
}

const app = (path: string, database: string): AppConfig => ({
  database,
  clickhouse: 'http://localhost:8123',
  channels: [search.public(path)],
})
test('single / multiple storage modes and explicit ownership', async () => {
  const shop = app('/s', 'shop'),
    reader = app('/r', 'reader')
  expect(resolveConfig(shop)[0]?.app).toBe('default')
  expect(resolveConfig({ apps: { shop, reader } }).map((b) => b.database)).toEqual([
    'shop',
    'reader',
  ])
  reader.database = 'shop'
  expect(() => resolveConfig({ apps: { shop, reader } })).toThrow()
  reader.tables = { search: 'reader_search' }
  expect(resolveConfig({ apps: { shop, reader } })[1]?.table).toBe('reader_search')
  reader.tables = shop.tables = { search: { name: 'all_search', shared: true } }
  const bindings = resolveConfig({ apps: { shop, reader } })
  const rows = await Promise.all(bindings.map((b) => prepareRow(b, event, now)))
  expect(rows.map((row) => row.app_id)).toEqual(['shop', 'reader'])
  expect(rows[0]?.properties.hasResults).toBe('false')

  for (const extra of [
    { app_id: 'reader' },
    { receivedAt: 1 },
    { retentionClass: 'test' },
    { properties: { ...event.properties, query: 'secret' } },
  ]) {
    await expect(prepareRow(bindings[0]!, { ...event, ...extra }, now)).rejects.toThrow()
  }

  expect(() =>
    resolveConfig({
      apps: {
        shop,
        reader: {
          ...reader,
          channels: [
            defineChannel('search', { retention: '1d', events: { open: {} } }).public('/other'),
          ],
        },
      },
    }),
  ).toThrow()
})
test('tracker rejects extra properties before sending and binds types', async () => {
  const sent: unknown[] = []
  const track = search.tracker({
    endpoint: '/events',
    transport: async (e) => {
      sent.push(e)
    },
  })
  await track('completed', { hasResults: false, origin: 'ios' })
  if (false) {
    // @ts-expect-error unknown origin
    await track('completed', { hasResults: false, origin: 'typo' })
    // @ts-expect-error unknown event
    await track('other', {})
  }
  const props = { hasResults: true, origin: 'web', extra: 1 } as const
  await expect(track('completed', props)).rejects.toThrow()
  expect(sent).toHaveLength(1)
})
test('strict Standard Schema adapters and deterministic description', async () => {
  for (const schema of [z.strictObject({ ok: z.boolean() }), v.strictObject({ ok: v.boolean() })]) {
    const channel = defineChannel('product', {
      retention: { production: '90d' },
      events: { test: schema },
    })
    expect(channel.describe().events.test?.ok?.kind).toEqual('boolean')
    const data = { ...event, event: 'test', properties: { ok: false } }
    expect((await channel.parse(data, now)).properties).toEqual({ ok: false })
    await expect(
      channel.parse({ ...data, properties: { ok: false, query: 'bad' } }, now),
    ).rejects.toThrow()
  }
})
test('time and retention class are server controlled', async () => {
  const b = resolveConfig(app('/', 'demo'))[0] as Binding
  await expect(
    prepareRow(b, { ...event, occurredAt: '2026-11-01T00:00:00.000Z' }, now),
  ).rejects.toThrow()
  await expect(
    prepareRow(b, { ...event, occurredAt: '2027-01-01T00:00:00.000Z' }, now),
  ).rejects.toThrow()
})

test('custom contract translates legacy envelopes while keeping server-owned fields', async () => {
  const legacy = defineChannel('legacy', {
    retention: { production: '90d' },
    events: { ping: { ok: prop.boolean() } },
    contract: {
      parse(input) {
        const raw = input as { id: string; occurredAt: string; ok: boolean }

        return { id: raw.id, event: 'ping', occurredAt: raw.occurredAt, properties: { ok: raw.ok } }
      },
    },
  })
  const [b] = resolveConfig({
    database: 'demo',
    clickhouse: 'http://localhost:8123',
    channels: [legacy.public('/v1/events')],
  })
  const row = await prepareRow(
    b!,
    {
      id: 'legacy-1',
      occurredAt: now.toISOString(),
      receivedAt: '2020-01-01T00:00:00.000Z',
      retentionClass: 'spoofed',
      ok: true,
    },
    now,
  )
  expect(row.received_at).toBe(now.toISOString())
  expect(row.retention_class).toBe('production')
  expect(row.properties).toEqual({ ok: 'true' })
})
