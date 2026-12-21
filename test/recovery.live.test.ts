import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineChannel, prop } from '../src/channel.js'
import { resolveConfig } from '../src/config.js'
import { createFloven } from '../src/http/index.js'
import { analytics, count, events } from '../src/metrics/index.js'
import { openQuarantine } from '../src/quarantine.js'
import { ddl } from '../src/schema/index.js'
import { createStore } from '../src/store.js'
import delivery from '../clients/smoke/delivery.json'

const url = process.env.FLOVEN_TEST_CLICKHOUSE_URL

test.skipIf(!url)('a partial row failure and lost INSERT reply converge under FINAL and the SDK metric', async () => {
  if (new URL(url!).hostname !== '127.0.0.1' && new URL(url!).hostname !== 'localhost' && new URL(url!).hostname !== '[::1]') {
    throw new Error('loopback only')
  }
  const directory = mkdtempSync(join(tmpdir(), 'floven-recovery-'))
  const database = 'floven_recovery_' + crypto.randomUUID().replaceAll('-', '')
  const scope = { app: 'default', channel: 'search', codes: ['invalid_row','invalid_event'] as const }
  const storage = openQuarantine(directory)
  const quarantine = { store: storage, rules: [scope], ttlMs: 60000, maxBytes: 100000, maxRecordBytes: 4096 }
  const make = (fixed: boolean) => defineChannel('search', {
    version: 2,
    upgrades: fixed ? { 1: event => event } : {},
    retention: '90d',
    events: { search_completed: { hasResults: prop.boolean(), count: prop.int({ min: 0, max: 10 }) } },
    delivery: { retries: 0, flushIntervalMs: 5, timeoutMs: 30000 },
    storage: { columns: { count: 'UInt32' } },
    row: (event, row) => !fixed && event.id === 'offline-b' ? { ...row, count: 'invalid' } : row,
  })
  const config = (channel: ReturnType<typeof make>) => ({ clickhouse: url!, database,
    channels: [channel.public('/search', { acknowledgement: 'written' })] })
  const fixed = make(true)
  const binding = resolveConfig(config(fixed))[0]!
  const store = createStore(binding)
  const body = delivery.offline.map((item,i) => ({ ...item, version: 2, occurredAt: new Date(Date.now() - 60000 + i).toISOString() }))
  const post = (input: unknown) => new Request('http://localhost/search', { method: 'POST', body: JSON.stringify(input) })
  const before = createFloven(config(make(false)), { quarantine })
  let lost = false
  const after = createFloven(config(fixed), { quarantine, store: () => ({ ...store, close: undefined,
    async insert(rows) {
      await store.insert(rows)
      if (!lost) {
        lost = true
        throw Object.assign(new Error('lost acknowledgement'), { kind: 'transient' })
      }
    },
  }) })
  const final = async () => Number(await store.query('SELECT count() FROM ' + database + '.search FINAL'))
  const metric = async () => (await analytics(binding).query(count(events(fixed).search_completed)).last('1d').run(store))[0]?.value

  try {
    await store.query('CREATE DATABASE ' + database)
    await store.query(ddl(binding))
    const old = { ...body[0], id: 'legacy', version: 1 }
    expect(await (await before.fetch(post([body[0], old, body[2]]))).json()).toEqual({ code: 'invalid_event', index: 1 })
    expect(await final()).toBe(0)
    expect(await (await before.fetch(post(body))).json()).toEqual({ code: 'invalid_row', index: 1 })
    await before.flush()
    expect(await final()).toBe(2)
    expect(await after.replay(scope)).toMatchObject({ eligible: 2, written: 0 })
    expect(await final()).toBe(2)
    const execute = () => after.replay({ ...scope, execute: true })
    expect(await execute()).toMatchObject({ written: 1, unavailable: 1 })
    expect(await execute()).toMatchObject({ written: 1, unavailable: 0 })
    expect((await execute()).selected).toBe(0)
    expect(await final()).toBe(4)
    expect(await metric()).toBe(4)
    expect(await storage.list('default','search')).toEqual([])
  } finally {
    await before.close()
    await after.close()
    storage.close()
    rmSync(directory, { recursive: true, force: true })
    await store.query('DROP DATABASE IF EXISTS ' + database + ' SYNC')
    await store.close?.()
  }
}, 60000)
