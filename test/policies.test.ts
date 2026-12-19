import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineChannel, hashProperty, prepareRow, prop, resolveConfig } from '../src/index.js'
import { describe as snapshot } from '../src/check.js'
import { generateClients } from '../src/codegen/index.js'

const now = new Date('2026-12-19T00:00:00Z')
const channel = defineChannel('page', {
  version: 2,
  retention: '7d',
  upgrades: { 1: ({ event, properties }) => ({ event, properties: { ...properties, duration: 0 } }) },
  events: {
    opened: {
      visitor: prop.hash(prop.string(40)),
      tag: prop.mask(prop.string(32)),
      duration: prop.duration('ms'),
      source: prop.maxAgeAtIngest(prop.string(32), '1d'),
    },
  },
})
const config = {
  database: 'test',
  clickhouse: 'http://127.0.0.1:8123',
  channels: [channel],
  hashKey: 'a'.repeat(32),
}
const [binding] = resolveConfig(config)
const legacy = {
  id: 'evt1',
  event: 'opened',
  occurredAt: '2026-12-18T00:00:00.000Z',
  properties: { visitor: 'alice', tag: 'internal', source: 'feed' },
}

test('upgrades preserve identity and protect fields even across module instances', async () => {
  expect(() => resolveConfig({ ...config, hashKey: undefined })).toThrow()
  expect(JSON.stringify(snapshot([binding!]))).not.toContain(config.hashKey)
  const visitor = await hashProperty(binding!, 'visitor', 'alice')
  expect(visitor).toMatch(/^[0-9a-f]{64}$/)
  expect(await hashProperty({ ...binding!, app: 'other' }, 'visitor', 'alice')).not.toBe(visitor)
  const row = await prepareRow({ ...binding!, channel: { ...channel } }, legacy, now)
  expect(row.event_id).toBe(legacy.id)
  expect(row.occurred_at).toBe(legacy.occurredAt)
  expect(row.properties).toEqual({ visitor, tag: '[masked]', duration: '0' })
  const recent = await prepareRow(binding!, { ...legacy, occurredAt: now.toISOString() }, now)
  expect(recent.properties.source).toBe('feed')
  await expect(channel.parse({ ...legacy, version: 3 }, now)).rejects.toThrow(
    'unsupported_event_version',
  )
})

test('generated clients use the declared wire version and bounded single-line strings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'floven-v2-'))

  try {
    await generateClients([channel.describe()], { outDir: root, target: 'all' })
    const { PageEvents } = await import(join(root, 'typescript', 'client.ts'))
    const identity = { id: legacy.id, occurredAt: legacy.occurredAt }
    const props = { ...legacy.properties, duration: 50 }
    const body = JSON.parse(PageEvents.opened(identity, props).body)
    expect(body.version).toBe(2)
    expect(await channel.parse(body, now)).toEqual(body)
    expect(() => PageEvents.opened(identity, { ...props, source: 'x\ny' })).toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('native columns enforce the same field policies as the map, including upgrades and retries', async () => {
  const original = structuredClone(legacy)
  const visitor = await hashProperty(binding!, 'visitor', legacy.properties.visitor)

  for (const mode of ['hybrid', 'columns'] as const) {
    const protectedChannel = defineChannel('page', {
      retention: '7d',
      version: 2,
      upgrades: { 1: ({ event, properties }) => ({ event, properties: { ...properties, duration: 0 } }) },
      events: channel.describe().events,
      storage: {
        mode,
        columns: {
          visitor: 'String',
          tag: 'LowCardinality(String)',
          source: 'Nullable(String)',
          ...(mode === 'columns' ? { duration: 'UInt32' } : {}),
        },
      },
    })
    const [target] = resolveConfig({ ...config, channels: [protectedChannel] })

    for (const instance of [protectedChannel, { ...protectedChannel }]) {
      const row = await prepareRow({ ...target!, channel: instance }, legacy, now)
      expect(row).toMatchObject({ visitor, tag: '[masked]', source: null })
      expect(row.properties).toEqual(mode === 'hybrid' ? { duration: '0' } : {})
      expect(JSON.stringify(row)).not.toMatch(/alice|internal|feed/)
      const fresh = await prepareRow(target!, { ...legacy, occurredAt: now.toISOString() }, now)
      expect(fresh.source).toBe('feed')
    }
  }

  expect(legacy).toEqual(original)
})

test('rejects protection that cannot be represented without exposing values', () => {
  expect(() => defineChannel('page', {
    retention: '7d',
    storage: { columns: { visitor: 'UUID' } },
    events: { opened: { visitor: prop.hash(prop.string()) } },
  })).toThrow('protected_column_requires_string')
  expect(() => defineChannel('page', {
    retention: '7d',
    events: { opened: { tags: prop.array(prop.mask(prop.string())) } },
  })).toThrow('apply_policy_to_array_field')
})
