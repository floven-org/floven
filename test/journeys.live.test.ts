import { expect, test } from 'bun:test'
import { createClient } from '@clickhouse/client'
import { journeySql } from '../src/metrics/journeys.js'
import type { Journey, Step } from '../src/metrics/types.js'

const clickhouseUrl = process.env.FLOVEN_TEST_CLICKHOUSE_URL
const event = (name: string): Step => ({ channel: 'test', event: name, filters: {} })

type Row = {
  subject?: string
  event: string
  time: string
  item?: string
  touch?: string
  segment?: string
  period?: number
  bucket?: string
}

function source(rows: Row[]): string {
  const day = '2026-05-01'
  const selects = rows.map((row, index) => {
    const properties = [
      row.subject !== undefined && `'subject', '${row.subject}'`,
      row.item !== undefined && `'item', '${row.item}'`,
      row.touch !== undefined && `'touch', '${row.touch}'`,
    ]
      .filter(Boolean)
      .join(', ')

    return `SELECT ['${row.segment ?? 'all'}'] AS _segment,
      toDateTime64('${row.bucket ?? day}', 3, 'UTC') AS _bucket, toUInt8(${row.period ?? 0}) AS _period,
      '${row.event}' AS event_name,
      toDateTime64('${row.time}', 3, 'UTC') AS occurred_at,
      toDateTime64('2026-05-04', 3, 'UTC') AS _until,
      CAST(map(${properties}), 'Map(String, String)') AS properties,
      '${String(index).padStart(3, '0')}' AS event_id`
  })

  return '(' + selects.join('\nUNION ALL\n') + ')'
}

function metric(
  kind: Journey['kind'],
  names: string[],
  options: Partial<Pick<Journey, 'same' | 'seconds' | 'limit' | 'model' | 'field'>> = {},
): Journey {
  return {
    kind,
    steps: names.map(event),
    by: 'subject',
    seconds: 86_400,
    limit: 10,
    model: 'linear',
    ...options,
  }
}

async function values(m: Journey, rows: Row[]): Promise<unknown[]> {
  const url = new URL(clickhouseUrl!)
  if (
    !['http:', 'https:'].includes(url.protocol)
    || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  ) {
    throw new Error('FLOVEN_TEST_CLICKHOUSE_URL must be a loopback ClickHouse HTTP endpoint')
  }
  const client = createClient({ url: clickhouseUrl! })

  try {
    const sql = journeySql(m, source(rows), (step) => `event_name = '${step.event}'`)
    const result = await client.query({
      query: `SELECT value FROM (${sql}) ORDER BY _period, _bucket, _segment`,
      format: 'JSONEachRow',
      clickhouse_settings: { output_format_json_quote_64bit_integers: 0 },
    })

    return (await result.json<{ value: unknown }>()).map((row) => row.value)
  } finally {
    await client.close()
  }
}

test.skipIf(!clickhouseUrl)('ordered funnels and sequences isolate entities and dimensions', async () => {
  const rows: Row[] = [
    { subject: 'one', event: 'start', item: 'a', time: '2026-05-01 03:00:00' },
    { subject: 'one', event: 'start', item: 'a', time: '2026-05-01 03:00:07' },
    { subject: 'one', event: 'middle', item: 'a', time: '2026-05-01 03:00:08' },
    { subject: 'one', event: 'end', item: 'a', time: '2026-05-01 03:00:10' },
    { subject: 'two', event: 'start', item: 'a', time: '2026-05-01 03:00:00' },
    { subject: 'two', event: 'middle', item: 'b', time: '2026-05-01 03:00:01' },
    { subject: 'two', event: 'end', item: 'b', time: '2026-05-01 03:00:02' },
    { subject: 'three', event: 'start', item: 'a', time: '2026-05-01 03:00:00' },
    { subject: 'four', event: 'middle', item: 'a', time: '2026-05-01 03:00:01' },
    { subject: 'four', event: 'end', item: 'a', time: '2026-05-01 03:00:02' },
    { subject: 'five', event: 'start', item: 'a', time: '2026-05-01 03:00:05' },
    { subject: 'five', event: 'middle', item: 'a', time: '2026-05-01 03:00:05' },
    { subject: 'five', event: 'end', item: 'a', time: '2026-05-01 03:00:04' },
    { subject: 'six', event: 'start', item: 'a', time: '2026-05-01 03:00:00' },
    { subject: 'six', event: 'middle', item: 'a', time: '2026-05-01 03:00:06' },
    { subject: 'six', event: 'end', item: 'a', time: '2026-05-01 03:00:07' },
    { subject: '', event: 'start', item: 'a', time: '2026-05-01 03:00:05' },
    { event: 'start', item: 'a', time: '2026-05-01 03:00:05' },
    { subject: 'one', event: 'end', item: 'a', time: '2026-05-01 03:00:10', segment: 'other' },
    { subject: 'one', event: 'end', item: 'a', time: '2026-05-01 03:00:10', period: 1 },
    { subject: 'one', event: 'start', item: 'a', time: '2026-05-02 03:00:10', bucket: '2026-05-02' },
  ]
  const steps = ['start', 'middle', 'end']
  const options = { same: 'item', seconds: 5 }
  expect(await values(metric('funnel', steps, options), rows)).toEqual([
    [5, 2, 1], [0, 0, 0], [1, 0, 0], [0, 0, 0],
  ])
  expect(await values(metric('sequence', steps, options), rows)).toEqual([1, 0, 0, 0])
  expect(await values(metric('funnel', ['start', 'start'], options), [rows[0]!])).toEqual([[1, 0]])
})

test.skipIf(!clickhouseUrl)('durations and paths preserve repeated events and event-id ordering', async () => {
  const rows: Row[] = [
    { subject: 'one', event: 'end', time: '2026-05-01 03:00:00.000' },
    { subject: 'one', event: 'start', time: '2026-05-01 03:00:00.000' },
    { subject: 'one', event: 'start', time: '2026-05-01 03:00:00.100' },
    { subject: 'one', event: 'end', time: '2026-05-01 03:00:00.250' },
    { subject: 'two', event: 'start', time: '2026-05-01 03:00:00.500' },
    { subject: 'two', event: 'end', time: '2026-05-01 03:00:00.500' },
    { subject: 'three', event: 'start', time: '2026-05-01 03:00:00.500' },
    { subject: 'three', event: 'end', time: '2026-05-01 03:00:02.500' },
    { subject: 'four', event: 'start', time: '2026-05-01 03:00:00.000' },
    { subject: 'four', event: 'start', time: '2026-05-01 03:00:02.000' },
    { subject: 'four', event: 'end', time: '2026-05-01 03:00:02.200' },
  ]
  expect(await values(metric('timeBetween', ['start', 'end'], { seconds: 1 }), rows)).toEqual([125])
  expect(await values(metric('timeBetween', ['start', 'except']), rows)).toEqual([null])
  expect(await values(metric('paths', ['start', 'end'], { limit: 2 }), rows)).toEqual([
    [[['start', 'end'], 2], [['end', 'start', 'start', 'end'], 1]],
  ])
})

test.skipIf(!clickhouseUrl)('retention, active days, frequency, cohorts and lifecycle', async () => {
  const rows: Row[] = [
    { subject: 'one', event: 'open', time: '2026-05-01 03:00:00' },
    { subject: 'one', event: 'open', time: '2026-05-03 09:00:00' },
    { subject: 'two', event: 'open', time: '2026-05-02 03:00:00' },
    { subject: 'three', event: 'open', time: '2026-05-02 03:00:00' },
    { subject: 'three', event: 'open', time: '2026-05-03 03:00:00' },
    { subject: 'four', event: 'open', time: '2026-05-03 03:00:00' },
    { subject: 'four', event: 'open', time: '2026-05-03 09:00:00' },
    { subject: 'five', event: 'open', time: '2026-05-01 03:00:00' },
    { subject: 'six', event: 'visit', time: '2026-05-01 03:00:00' },
    { subject: 'six', event: 'visit', time: '2026-05-03 03:00:00' },
  ]
  expect(await values(metric('retention', ['open', 'open']), rows)).toEqual([0.5])
  expect(await values(metric('retention', ['open', 'open'], { seconds: 259_200 }), rows)).toEqual([null])
  expect(await values(metric('stickiness', ['open']), rows)).toEqual([1.4])
  expect(await values(metric('frequency', ['open']), rows)).toEqual([1.6])
  expect(await values(metric('cohort', ['open']), rows)).toEqual([
    [['2026-05-01', 2], ['2026-05-02', 2], ['2026-05-03', 1]],
  ])
  expect(await values(metric('lifecycle', ['open']), rows)).toEqual([[3, 1, 1, 1, 1]])
})

test.skipIf(!clickhouseUrl)('attribution applies each model to eligible touches before each conversion', async () => {
  const rows: Row[] = [
    { subject: 'one', event: 'touch', touch: 'expired', time: '2026-05-01 03:00:00' },
    { subject: 'one', event: 'touch', touch: 'social', time: '2026-05-02 03:00:00' },
    { subject: 'one', event: 'touch', touch: 'social', time: '2026-05-02 03:00:01' },
    { subject: 'one', event: 'touch', touch: 'search', time: '2026-05-02 04:00:00' },
    { subject: 'one', event: 'buy', time: '2026-05-03 03:00:00' },
    { subject: 'one', event: 'buy', time: '2026-05-03 03:00:02' },
    { subject: 'one', event: 'touch', touch: 'after', time: '2026-05-03 03:00:02' },
    { subject: 'two', event: 'buy', time: '2026-05-03 03:00:02' },
    { subject: 'two', event: 'touch', time: '2026-05-03 03:00:01' },
    { subject: 'three', event: 'touch', touch: 'other', time: '2026-05-03 03:00:01' },
  ]
  const names = ['touch', 'buy']
  const options = { field: 'touch' }
  expect(await values(metric('attribution', names, { ...options, model: 'first' }), rows)).toEqual([[['search', 1], ['social', 1]]])
  expect(await values(metric('attribution', names, { ...options, model: 'last' }), rows)).toEqual([[['search', 2]]])
  const [[search, social]] = await values(metric('attribution', names, options), rows) as [Array<[string, number]>]
  expect(search?.[0]).toBe('search')
  expect(search?.[1]).toBeCloseTo(4 / 3)
  expect(social?.[0]).toBe('social')
  expect(social?.[1]).toBeCloseTo(2 / 3)
  expect(await values(metric('attribution', names, options), rows.slice(7))).toEqual([])
})
