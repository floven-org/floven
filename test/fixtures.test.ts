import { expect, test } from 'bun:test'
import { defineChannel, prop } from '../src/channel.js'
import { resolveConfig } from '../src/config.js'
import { verifyRows } from '../src/metrics/fixtures.js'
import type { RowFixture } from '../src/metrics/fixtures.js'
import type { Channel } from '../src/model.js'

function binding(row?: Channel['row'], shared = true) {
  const channel = defineChannel('fixture_events', {
    retention: '30d',
    events: { checked: { present: prop.boolean(), paired: prop.boolean() } },
    row,
  })

  return resolveConfig({
    database: 'fixtures',
    clickhouse: 'http://127.0.0.1:8123',
    channels: [channel],
    tables: { fixture_events: shared ? { name: 'events', shared } : 'events' },
  })[0]!
}

function delivery(i: number): RowFixture {
  const present = i % 2 === 0
  const paired = i % 3 === 0

  return {
    input: {
      id: 'synthetic-' + i,
      event: 'checked',
      occurredAt: '2026-01-01T09:30:00Z',
      properties: { present, paired },
    },
    now: '2026-01-01T10:00:00Z',
    expected: { present: String(present), paired: String(paired) },
  }
}

test('verifyRows accounts for replay and independently checks shared app identity', async () => {
  const deliveries = Array.from({ length: 100 }, (_, i) => delivery(i))
  deliveries.push(...deliveries.slice(0, 7).map(({ input, expected }) => ({
    input: { ...input, occurredAt: '2026-01-01T09:30:00.0Z' },
    now: '2026-01-01T11:00:00Z',
    expected,
  })))
  const result = await verifyRows(binding((_input, row) => ({ ...row, app_id: 'spoofed' })), deliveries)
  expect(result).toEqual({ passed: true, deliveries: 107, unique: 100, mismatches: [] })
  expect((await verifyRows(binding(undefined, false), deliveries)).passed).toBe(true)
})

test('verifyRows catches lost false, inverted values, and swaps with unchanged aggregate counts', async () => {
  const deliveries = [delivery(2), delivery(3)]
  const lostFalse = binding((_input, row) => ({
    ...row,
    properties: Object.fromEntries(Object.entries(row.properties).filter(([, value]) => value === 'true')),
  }))
  const inverted = binding((_input, row) => ({
    ...row, properties: { ...row.properties, present: String(row.properties.present === 'false') },
  }))
  const swapped = binding((_input, row) => ({
    ...row, properties: { present: row.properties.paired!, paired: row.properties.present! },
  }))

  for (const b of [lostFalse, inverted, swapped]) {
    expect(await verifyRows(b, deliveries)).toEqual({
      passed: false, deliveries: 2, unique: 2, mismatches: [0, 1],
    })
  }
})

test('verifyRows detects poisoned keys, replay changes, duplicates in conflict and hidden details', async () => {
  const first = delivery(0)
  const poisoned = binding((_input, row) => ({ ...row, event_id: 'replaced' }))
  expect((await verifyRows(poisoned, [first])).mismatches).toEqual([0])
  const poisonedOccurrence = binding((_input, row) => ({ ...row, occurred_at: '2026-01-01T09:31:00.000Z' }))
  expect((await verifyRows(poisonedOccurrence, [first])).mismatches).toEqual([0])
  const privatePoisoned = binding((_input, row) => ({ ...row, app_id: 'other' }), false)
  expect((await verifyRows(privatePoisoned, [first])).mismatches).toEqual([0])
  let deliveries = 0
  const changesOnReplay = binding((_input, row) => ++deliveries === 2 ? { ...row, event_id: 'replaced' } : row)
  expect((await verifyRows(changesOnReplay, [first])).mismatches).toEqual([0])

  const conflicting = { ...first, expected: { ...first.expected, paired: 'secret-expected' } }
  const separateOccurrence = { ...first, input: { ...first.input, occurredAt: '2026-01-01T09:31:00Z' } }
  const invalid = { ...first, now: 'invalid' }
  const result = await verifyRows(binding(), [first, conflicting, separateOccurrence, invalid])
  expect(result).toEqual({ passed: false, deliveries: 4, unique: 2, mismatches: [0, 1, 3] })
  const throwing = binding(() => {
    throw new Error('secret-exception')
  })
  expect(await verifyRows(throwing, [first])).toEqual({ passed: false, deliveries: 1, unique: 1, mismatches: [0] })
})
