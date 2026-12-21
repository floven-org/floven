import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineChannel, prop } from '../src/channel.js'
import { createFloven, type QuarantineOptions } from '../src/http/index.js'
import { openQuarantine } from '../src/quarantine.js'
import type { Row } from '../src/model.js'

const epoch = Date.parse('2026-12-20T12:00:00Z')
const input = { event: 'view', version: 1, id: 'original', occurredAt: new Date(epoch).toISOString(),
  properties: { old: 'sensitive' } }
const scope = { app: 'shop', channel: 'usage', codes: ['invalid_event','invalid_row'] as const }
const other = { ...scope, app: 'other' }
const valid = { ...input, version: 2, properties: { title: 'safe' } }

function config(upgrade = false) {
  const channel = defineChannel('usage', {
    version: 2, events: { view: { title: prop.mask(prop.string()) } }, retention: '1d',
    delivery: { batchSize: 1, retries: 0 },
    upgrades: upgrade ? { 1: ({event,properties}) => ({ event, properties: { title: properties.old } }) } : {},
  })
  const app = (database: string) => ({ database, clickhouse: 'http://localhost',
    channels: [channel.public('/' + database, { acknowledgement: 'written' })] })

  return { apps: { shop: app('shop'), other: app('other') } }
}

function post(value: unknown, path = 'shop') {
  return new Request('http://localhost/' + path, { method: 'POST', headers: { authorization: 'Bearer private-token' }, body: JSON.stringify(value) })
}

function setup() {
  let time = epoch
  const now = () => new Date(time)
  const dir = mkdtempSync(join(tmpdir(), 'floven-rejected-'))
  const store = openQuarantine(dir, { now })
  const quarantine: QuarantineOptions = { store, rules: [scope,other], ttlMs: 172800000, maxRecordBytes: 2048, maxBytes: 4096 }
  const rows: Row[] = []
  const launch = (upgrade = false, insert = async (batch: Row[]) => {
    rows.push(...batch)
  }) =>
    createFloven(config(upgrade), {
      quarantine, now, store: () => ({ ping: async () => true, query: async () => '', insert }),
    })

  return { now, dir, store, quarantine, rows, launch, advance(ms: number) {
    time += ms
  },
  close() {
    store.close(); rmSync(dir, { recursive: true, force: true })
  } }
}

test('quarantine saves only the rejected original, does a dry run, applies upgrades and policy under exclusive replay', async () => {
  const f = setup()

  try {
    const before = f.launch()
    expect((await before.fetch(post([valid, input, valid]))).status).toBe(422)
    await before.flush()
    const [entry] = await f.store.list('shop','usage')
    expect(entry).toMatchObject({ index: 1, reason: 'unsupported_version', expiresAt: epoch + 172800000 })
    expect(JSON.stringify(entry)).not.toContain('sensitive')
    const record = await f.store.read('shop', entry!.id)
    expect(record?.input).toEqual(input)
    expect(JSON.stringify(record)).not.toContain('private-token')
    expect((await before.replay({ ...scope, execute: true })).invalid).toBe(1)
    expect(await f.store.list('shop','usage')).toHaveLength(1)
    await before.close()
    expect(statSync(join(f.dir, 'quarantine.sqlite')).mode & 0o777).toBe(0o600)
    const after = f.launch(true)
    expect((await after.replay({ ...scope, from: epoch + 1 })).selected).toBe(0)
    expect((await after.replay({ ...scope, reasons: ['mapper'] })).selected).toBe(0)
    expect(await after.replay(scope)).toMatchObject({ dryRun: true, eligible: 1, written: 0 })
    expect(f.rows).toEqual([])
    const results = await Promise.all([1,2].map(() => after.replay({ ...scope, execute: true })))
    expect(results.reduce((sum, report) => sum + report.written, 0)).toBe(1)
    expect((await after.replay({ ...scope, execute: true })).selected).toBe(0)
    expect(f.rows).toMatchObject([{ event_id: input.id, occurred_at: input.occurredAt, properties: { title: '[masked]' } }])
    expect(await f.store.read('shop',entry!.id)).toBeUndefined()
    await after.close()
  } finally {
    f.close()
  }
})

test('unknown write result retains the original deadline, both TTLs apply and missing identity is skipped', async () => {
  const f = setup()

  try {
    const before = f.launch()
    await before.fetch(post(input))
    await before.fetch(post({ ...input, id: undefined }))
    await before.close()
    const after = f.launch(true, async () => {
      throw new Error('connection dropped')
    })
    const run = () => after.replay({ ...scope, execute: true })
    expect(await run()).toMatchObject({ missingIdentity: 1, unavailable: 1 })
    f.advance(86400000)
    expect(await run()).toMatchObject({ missingIdentity: 1, expired: 1 })
    const [entry] = await f.store.list('shop','usage')
    expect(entry?.expiresAt).toBe(epoch + 172800000)
    f.advance(86400000)
    expect(await f.store.read('shop',entry!.id)).toBeUndefined()
    expect((await run()).selected).toBe(0)
    expect(f.store.sweep()).toBe(2)
    await after.close()
  } finally {
    f.close()
  }
})

test('isolates app namespaces, manual deletion, purge and storage failure without changing 422', async () => {
  const f = setup()

  try {
    const app = f.launch()
    await app.fetch(post(input))
    await app.fetch(post(input, 'other'))
    await app.flush()
    const [entry] = await f.store.list('shop','usage')
    expect(await f.store.read('other',entry!.id)).toBeUndefined()
    expect(await f.store.remove('other',entry!.id)).toBe(false)
    expect(await f.store.remove('shop',entry!.id)).toBe(true)
    expect(await f.store.clear('other', 'unknown')).toBe(0)
    expect(await f.store.clear('other')).toBe(1)
    f.quarantine.maxRecordBytes = 1
    expect((await app.fetch(post(input))).status).toBe(422)
    f.quarantine.maxRecordBytes = 2048
    f.quarantine.maxBytes = 500
    await app.fetch(post(input))
    await app.fetch(post(input))
    await app.flush()
    f.store.save = () => {
      throw new Error('private-token')
    }
    expect((await app.fetch(post(input))).status).toBe(422)
    await app.flush()
    const text = await (await app.fetch(new Request('http://localhost/metrics'))).text()
    expect(text).toContain('floven_quarantine_saved_total{app="shop",channel="usage"} 2')
    expect(text).toContain('floven_quarantine_limited_total{app="shop",channel="usage"} 2')
    expect(text).toContain('floven_quarantine_errors_total{app="shop",channel="usage"} 1')
    expect(text).not.toContain('private-token')
    f.store.list = () => {
      throw new Error('private-token')
    }
    expect(await app.replay(scope)).toMatchObject({ storageErrors: 1, selected: 0, written: 0 })
    await app.close()
  } finally {
    f.close()
  }
})

test('only an unambiguously rejected storage row can be recovered', async () => {
  const f = setup()

  try {
    const app = f.launch(false, async batch => {
      if (batch[0]?.event_id === 'bad') {
        throw Object.assign(new Error(), { kind: 'row' })
      }
      f.rows.push(...batch)
    })
    const bad = { ...valid, id: 'bad' }
    expect(await (await app.fetch(post([valid, bad]))).json()).toEqual({ code: 'invalid_row', index: 1 })
    await app.fetch(post([]))
    await app.fetch(new Request('http://localhost/shop', { method: 'POST', body: '{' }))
    await app.close()
    const entries = await f.store.list('shop','usage')
    expect(entries).toHaveLength(1)
    expect((await f.store.read('shop', entries[0]!.id))?.input).toEqual(bad)
    expect(f.rows).toHaveLength(1)
  } finally {
    f.close()
  }
})

test('private quarantine survives reopening and expires automatically even without another request', async () => {
  const f = setup()
  const app = f.launch()
  await app.fetch(post(input))
  await app.close()
  const [entry] = await f.store.list('shop', 'usage')
  expect(() => openQuarantine(f.dir, { now: f.now })).toThrow()
  f.store.close()
  const reopened = openQuarantine(f.dir, { now: f.now, sweepMs: 5 })

  try {
    expect(await reopened.read('shop', entry!.id)).toMatchObject({ input })
    const disconnected = createFloven(config(), {
      now: f.now,
      store: () => ({ ping: async () => true, query: async () => '', insert: async () => {} }),
      samples: [{ ...scope, percent: 100, perMinute: 1, ttlMs: 1000 }],
    })
    await disconnected.fetch(post(input))
    expect(disconnected.rejectionSamples('shop', 'usage')).toHaveLength(1)
    await expect(disconnected.replay(scope)).rejects.toThrow('quarantine_unavailable')
    await disconnected.close()
    expect(await reopened.list('shop', 'usage')).toHaveLength(1)
    f.advance(172800000)
    expect(await reopened.read('shop', entry!.id)).toBeUndefined()
    await Bun.sleep(40)
    expect(reopened.sweep()).toBe(0)
    expect(reopened.sweepErrors).toBe(0)
  } finally {
    reopened.close()
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('a parser cannot extend TTL, substitute a fresh identity or replay an item deleted during validation', async () => {
  const f = setup()

  try {
    const original = f.launch()
    await original.fetch(post(input))
    await original.close()
    const row = { id: 'new-id', event: 'view', properties: { title: 'fixed' }, occurredAt: input.occurredAt }
    let remove = false
    const channel = defineChannel('usage', {
      retention: '1d',
      events: { view: { title: prop.string() } },
      contract: {
        async parse() {
          if (remove) {
            await f.store.clear('shop')

            return { ...row, id: input.id }
          }

          return row
        },
      },
    })
    const after = createFloven({ apps: { shop: {
      database: 'shop', channels: [channel], clickhouse: 'http://localhost',
    } } }, {
      now: f.now, quarantine: f.quarantine,
      store: () => ({ ping: async () => true, query: async () => '', insert: async entries => {
        f.rows.push(...entries)
      } }),
    })
    expect(await after.replay({ ...scope, execute: true })).toMatchObject({ missingIdentity: 1, written: 0 })
    remove = true
    expect(await after.replay({ ...scope, execute: true })).toMatchObject({ expired: 1, written: 0 })
    expect(f.rows).toEqual([])
    await after.close()
  } finally {
    f.close()
  }
})
