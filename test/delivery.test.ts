import { expect, test } from 'bun:test'
import { BatchWriter, BufferedIngest } from '../src/delivery.js'
import type { Binding, Row, Store } from '../src/model.js'

const binding = { app: 'shop', channel: { name: 'search' } } as Binding

function row(id: string): Row {
  return {
    event_id: id,
    event_name: 'search_completed',
    occurred_at: '',
    received_at: '',
    retention_class: 'default',
    properties: {},
  }
}

function store(insert: Store['insert']): Store {
  return { insert, ping: async () => true, query: async () => '' }
}

for (const kind of ['row', 'permanent', 'unknown'] as const) {
  test(`only confirmed row errors split a batch (${kind})`, async () => {
    const calls: string[][] = []
    const writer = new BatchWriter(
      binding,
      store(async (rows) => {
        calls.push(rows.map((row) => row.event_id))
        if (rows.some((row) => row.event_id === 'bad')) {
          throw Object.assign(new Error('sensitive'), { kind })
        }
      }),
    )
    const results = await writer.write([row('good'), row('bad')])
    expect(results.map((result) => result.status)).toEqual(
      kind === 'row' ? ['written', 'rejected'] : ['unavailable', 'unavailable'],
    )
    expect(calls).toEqual(kind === 'row' ? [['good', 'bad'], ['good'], ['bad']] : [['good', 'bad']])
  })
}

test('request completion belongs to its own rows across flushes', async () => {
  let confirm!: () => void
  const writer = new BatchWriter(
    binding,
    store(async (rows) => {
      if (rows.some((row) => row.event_id === 'A')) {
        await new Promise<void>((resolve) => {
          confirm = resolve
        })
      }
    }),
  )
  const queue = new BufferedIngest(writer)
  const a = queue.enqueue([row('A')], 'written')
  if (!a.accepted) {
    throw new Error('Expected accepted request')
  }
  const first = queue.flush()
  const b = queue.enqueue([row('B')], 'written')
  if (!b.accepted) {
    throw new Error('Expected accepted request')
  }
  const second = queue.flush()
  let aDone = false
  void a.completion.then(() => {
    aDone = true
  })
  await Promise.resolve()
  expect(aDone).toBe(false)
  await Promise.resolve()
  confirm()
  await Promise.all([first, second])
  expect(await a.completion).toEqual([{ status: 'written' }])
  expect(await b.completion).toEqual([{ status: 'written' }])
  await queue.close()
})

test('retries transient failures with the same row identity', async () => {
  const calls: Row[][] = []
  const writer = new BatchWriter(
    { ...binding, channel: { ...binding.channel, delivery: { retries: 1, baseDelayMs: 1 } } },
    store(async (rows) => {
      calls.push(rows)
      if (calls.length === 1) {
        throw Object.assign(new Error('sensitive'), { kind: 'transient' })
      }
    }),
  )
  const event = row('retry')
  expect(await writer.write([event])).toEqual([{ status: 'written' }])
  expect(calls).toEqual([[event], [event]])
})

test('shutdown settles queued and reliable requests within its deadline', async () => {
  const entries: unknown[] = []
  const hanging = store(async () => new Promise<void>(() => {}))
  let closed = false
  hanging.close = async () => {
    closed = true
  }
  const writer = new BatchWriter(binding, hanging, {
    shutdownMs: 10,
    dlq: (entry) => {
      entries.push(entry)
    },
  })
  const queue = new BufferedIngest(writer)
  const publicRequest = queue.enqueue([row('sensitive')], 'queued')
  const relayRequest = queue.enqueue([row('relay')], 'written')
  if (!publicRequest.accepted || !relayRequest.accepted) {
    throw new Error('Expected accepted requests')
  }
  await queue.close()
  expect(closed).toBe(true)
  expect(await relayRequest.completion).toEqual([{ status: 'unavailable', reason: 'deadline' }])
  expect(writer.metrics.lost).toBe(1)
  expect(writer.metrics.queued).toBe(0)
  expect(entries).toEqual([{ app: 'shop', channel: 'search', reason: 'deadline' }])
})
