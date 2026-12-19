import { expect, test } from 'bun:test'
import { check, describe, inspect } from '../src/check.js'
import { memoryDlq } from '../src/dlq.js'
import { BatchWriter, defineChannel, prop, resolveConfig } from '../src/index.js'
import { type KafkaBatch, kafka } from '../src/kafka.js'
import { countEvents, deduplicated } from '../src/sql.js'

const search = defineChannel('search', {
  retention: '30d',
  events: { completed: { ok: prop.boolean() } },
})

const [binding] = resolveConfig({
  apps: {
    one: {
      database: 'sample',
      clickhouse: 'http://localhost:8123',
      channels: [search],
      tables: { search: { name: 'all_search', shared: true } },
    },
  },
})

const now = new Date()
const event = {
  event: 'completed',
  id: 'hidden',
  occurredAt: now.toISOString(),
  properties: { ok: false },
}
test('shared reports never mix apps or interpolate untrusted event names', () => {
  expect(deduplicated(binding!)).toContain("FINAL WHERE app_id = 'one'")
  expect(countEvents(binding!, 'completed')).toContain("event_name = 'completed'")
  expect(() => countEvents(binding!, "' OR true")).toThrow()
})
test('DLQ retains only bounded diagnostic metadata', () => {
  const dlq = memoryDlq(1)

  for (const reason of ['row', 'deadline']) {
    dlq.write({ app: 'one', channel: 'search', reason, id: 'hidden' })
  }

  expect(dlq.read()).toEqual([{ app: 'one', channel: 'search', reason: 'deadline' }])
})
test('consumer commits only confirmed writes and preserves 64-bit offsets', async () => {
  for (const mode of ['accepted', 'lost', 'invalid', 'aborted']) {
    const committed: unknown[] = []
    const abort = new AbortController()
    let next: KafkaBatch | null = {
      topic: 'search',
      partition: 2,
      messages: [
        { value: JSON.stringify(mode === 'invalid' ? {} : event), offset: '9007199254740993' },
      ],
    }
    const writer = new BatchWriter(binding!, {
      async insert(rows) {
        expect(rows[0]?.app_id).toEqual('one')
        if (mode === 'lost') {
          throw new Error('unknown')
        }
        if (mode === 'aborted') {
          abort.abort()
        }
      },
      async ping() {
        return true
      },
      async query() {
        return ''
      },
    })
    const consumer = kafka(
      writer,
      {
        async pull() {
          const batch = next
          next = null

          return batch
        },
        async commit(position) {
          committed.push(position)
        },
      },
      'search',
    )
    const run = consumer.run(abort.signal)
    if (mode === 'lost' || mode === 'invalid') {
      await expect(run).rejects.toThrow()
    } else {
      await run
    }
    expect(committed).toEqual(
      mode === 'accepted' ? [{ topic: 'search', partition: 2, offset: '9007199254740994' }] : [],
    )
  }
})
test('consumer with DLQ skips tombstones, isolates invalid messages, and commits valid rows', async () => {
  const inserted: unknown[] = []
  const committed: unknown[] = []
  const dlq = memoryDlq(10)
  let next: KafkaBatch | null = {
    topic: 'search',
    partition: 0,
    messages: [
      { value: null, offset: '10' },
      { value: '{not-json', offset: '11' },
      { value: JSON.stringify(event), offset: '12' },
    ],
  }
  const writer = new BatchWriter(binding!, {
    async insert(rows) {
      inserted.push(...rows)
    },
    async ping() {
      return true
    },
    async query() {
      return ''
    },
  })
  const consumer = kafka(
    writer,
    {
      async pull() {
        const batch = next
        next = null

        return batch
      },
      async commit(position) {
        committed.push(position)
      },
    },
    'search',
    { dlq: (entry) => dlq.write(entry), skipTombstones: true },
  )
  await consumer.run(new AbortController().signal)
  expect(inserted).toHaveLength(1)
  expect(dlq.read()).toEqual([{ app: 'one', channel: 'search', reason: 'invalid_message' }])
  expect(committed).toEqual([{ topic: 'search', partition: 0, offset: '13' }])
})
test('consumer with DLQ records row rejections before committing and fails if DLQ fails', async () => {
  const inserted: string[] = []
  const committed: unknown[] = []
  const dlq = memoryDlq(10)
  const good = { ...event, id: 'good-row' }
  const bad = { ...event, id: 'bad-row' }
  let next: KafkaBatch | null = {
    topic: 'search',
    partition: 0,
    messages: [
      { value: JSON.stringify(good), offset: '20' },
      { value: JSON.stringify(bad), offset: '21' },
    ],
  }
  const writer = new BatchWriter(binding!, {
    async insert(rows) {
      if (rows.some((r) => r.event_id === 'bad-row')) {
        throw Object.assign(new Error('bad row'), { kind: 'row' })
      }
      inserted.push(...rows.map((r) => r.event_id))
    },
    async ping() {
      return true
    },
    async query() {
      return ''
    },
  })
  const consumer = kafka(
    writer,
    {
      async pull() {
        const batch = next
        next = null

        return batch
      },
      async commit(position) {
        committed.push(position)
      },
    },
    'search',
    { dlq: (entry) => dlq.write(entry) },
  )
  await consumer.run(new AbortController().signal)
  expect(inserted).toEqual(['good-row'])
  expect(dlq.read()).toEqual([{ app: 'one', channel: 'search', reason: 'row' }])
  expect(committed).toEqual([{ topic: 'search', partition: 0, offset: '22' }])

  // If the DLQ sink itself fails on a rejected row, the offset must not be committed.
  const committedOnDlqFail: unknown[] = []
  let failBatch: KafkaBatch | null = {
    topic: 'search',
    partition: 0,
    messages: [{ value: JSON.stringify(bad), offset: '22' }],
  }
  const failingConsumer = kafka(
    writer,
    {
      async pull() {
        const batch = failBatch
        failBatch = null

        return batch
      },
      async commit(position) {
        committedOnDlqFail.push(position)
      },
    },
    'search',
    {
      async dlq() {
        throw new Error('dlq_down')
      },
    },
  )
  await expect(failingConsumer.run(new AbortController().signal)).rejects.toThrow('dlq_down')
  expect(committedOnDlqFail).toEqual([])
})
test('consumer does not swallow row mapper bugs as invalid_message or commit offsets', async () => {
  const brokenChannel = defineChannel('broken', {
    retention: '30d',
    events: { completed: { ok: prop.boolean() } },
    row() {
      throw new TypeError('mapper bug')
    },
  })
  const [brokenBinding] = resolveConfig({
    apps: {
      one: {
        database: 'sample',
        clickhouse: 'http://localhost:8123',
        channels: [brokenChannel],
      },
    },
  })
  const committed: unknown[] = []
  const dlq = memoryDlq(10)
  let next: KafkaBatch | null = {
    topic: 'broken',
    partition: 0,
    messages: [{ value: JSON.stringify(event), offset: '30' }],
  }
  const writer = new BatchWriter(brokenBinding!, {
    async insert() {},
    async ping() {
      return true
    },
    async query() {
      return ''
    },
  })
  const consumer = kafka(
    writer,
    {
      async pull() {
        const batch = next
        next = null

        return batch
      },
      async commit(position) {
        committed.push(position)
      },
    },
    'broken',
    { dlq: (entry) => dlq.write(entry) },
  )
  await expect(consumer.run(new AbortController().signal)).rejects.toThrow('row_mapper_failed')
  expect(dlq.read()).toEqual([])
  expect(committed).toEqual([])
})
test('consumer routes multi-app shared topic batches to per-app writers and commits once', async () => {
  const bindings = resolveConfig({
    apps: {
      one: {
        database: 'sample',
        clickhouse: 'http://localhost:8123',
        channels: [search],
        tables: { search: { name: 'all_search', shared: true } },
      },
      two: {
        database: 'sample',
        clickhouse: 'http://localhost:8123',
        channels: [search],
        tables: { search: { name: 'all_search', shared: true } },
      },
    },
  })
  const inserted: { app_id?: string; event_id: string }[] = []
  const committed: unknown[] = []
  const dlq = memoryDlq(10)
  const store = {
    async insert(rows: { app_id?: string; event_id: string }[]) {
      inserted.push(...rows)
    },
    async ping() {
      return true
    },
    async query() {
      return ''
    },
  }
  const writers = Object.fromEntries(bindings.map((b) => [b.app, new BatchWriter(b, store)]))
  let next: KafkaBatch | null = {
    topic: 'search',
    partition: 1,
    messages: [
      { value: JSON.stringify({ app: 'one', ...event, id: 'e1' }), offset: '1' },
      { value: JSON.stringify({ app: 'two', ...event, id: 'e2' }), offset: '2' },
      { value: JSON.stringify({ app: 'unknown', ...event, id: 'e3' }), offset: '3' },
    ],
  }
  const consumer = kafka(
    writers,
    {
      async pull() {
        const batch = next
        next = null

        return batch
      },
      async commit(position) {
        committed.push(position)
      },
    },
    'search',
    { dlq: (entry) => dlq.write(entry), skipTombstones: true },
  )
  await consumer.run(new AbortController().signal)
  expect(inserted.map((r) => [r.app_id, r.event_id])).toEqual([
    ['one', 'e1'],
    ['two', 'e2'],
  ])
  expect(dlq.read()).toEqual([{ app: 'one', channel: 'search', reason: 'invalid_message' }])
  expect(committed).toEqual([{ topic: 'search', partition: 1, offset: '4' }])
})
test('check distinguishes an unavailable snapshot from incompatible clients', async () => {
  const config = [binding!]
  expect((await check(config)).rollout).toBe('unknown')
  const changed = defineChannel('search', {
    retention: '30d',
    events: { completed: { ok: prop.boolean(), locale: prop.enum(['en', 'de']) } },
  })
  const report = await check([{ ...binding!, channel: changed }], describe(config), [
    { label: 'ios 1.4', app: 'one', channel: 'search', input: event, now: now.toISOString() },
  ])
  expect(report.rollout).toBe('expand_contract_first')
  expect(report.issues.map((i) => i.code)).toContain('fixture_rejected')
  expect(JSON.stringify(await inspect(config, 'completed', event, now))).not.toContain('hidden')
})
