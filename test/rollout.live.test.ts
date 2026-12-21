import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { defineChannel, prop } from '../src/channel.js'
import { check, describe } from '../src/check.js'
import { resolveConfig } from '../src/config.js'
import { createFloven } from '../src/http/index.js'
import { analytics, count, events, ratio } from '../src/metrics/index.js'
import type { AppConfig, Channel, WireEvent } from '../src/model.js'
import { ddl } from '../src/schema/index.js'
import { createStore } from '../src/store.js'

const previous = defineChannel('search', {
  retention: '7d',
  events: { completed: { hasResults: prop.boolean() } },
})
const current = defineChannel('search', {
  retention: '7d',
  version: 2,
  upgrades: {
    1: ({ event, properties }) => {
      const { hasResults, ...rest } = properties

      return { event, properties: { ...rest, found: hasResults } }
    },
  },
  events: { completed: { found: prop.boolean() } },
})

function config(channel: Channel, database: string, clickhouse: string, table: string): AppConfig {
  return {
    target: 'local',
    clickhouse,
    database,
    tables: { search: table },
    channels: [{ channel, route: { path: '/events', mode: 'public', acknowledgement: 'written' } }],
  }
}

test('a receiver upgrade accepts queued v1 events but rollback cannot accept v2', async () => {
  const cfg = (channel: Channel) =>
    resolveConfig(config(channel, 'test', 'http://127.0.0.1:8123', 'events'))
  const report = await check(cfg(current), describe(cfg(previous)))
  expect(report.rollout).toBe('server_first')
  expect(report.rollback).toBe('old_server_rejects_new_events')

  const now = new Date()
  const event = { id: 'one', occurredAt: now.toISOString(), event: 'completed' }
  const old = { ...event, properties: { hasResults: false } }
  const next = { ...event, version: 2, properties: { found: false } }
  expect(await current.parse(old, now)).toEqual(next)
  await expect(previous.parse(next, now)).rejects.toThrow('unsupported_event_version')
})

const url = process.env.FLOVEN_TEST_CLICKHOUSE_URL
const rbac = process.env.FLOVEN_TEST_CLICKHOUSE_RBAC === '1'

test.skipIf(!url)(
  'the same SDK preserves every search outcome across a contract rollout and queue replay',
  async () => {
    const connection = new URL(url!)
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(connection.hostname)) {
      throw new Error('Use an isolated loopback ClickHouse server')
    }
    const db = 'floven_rollout_' + randomUUID().replaceAll('-', '')
    const user = db + '_writer'
    const admin = createStore(resolveConfig(config(previous, db, url!, 'before'))[0]!)
    const now = new Date()
    const time = new Date(+now - 1000)
    const v1: WireEvent[] = []
    const v2: WireEvent[] = []
    const options = (out: WireEvent[]) => ({
      id: () => 's_' + out.length,
      now: () => time,
      transport: async (event: WireEvent) => out.push(event),
    })
    const first = previous.tracker(options(v1))
    const second = current.tracker(options(v2))

    for (let i = 0; i < 100; i++) {
      await first('completed', { hasResults: i >= 12 })
      await second('completed', { found: i >= 12 })
    }

    const before = config(previous, db, url!, 'before')
    const after = config(current, db, url!, 'after')
    const retries = [0, 1, 12, 25, 41, 74, 99].map((i) => v1[i]!)

    async function ingest(settings: AppConfig, batch: WireEvent[]) {
      const app = createFloven({ ...settings, clickhouse: connection.href }, { now: () => now })

      try {
        const ready = await app.fetch(new Request('http://localhost/ready'))
        expect(ready.status).toBe(200)

        for (const events of [batch, retries]) {
          const response = await app.fetch(
            new Request('http://localhost/events', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ events }),
            }),
          )
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({ written: events.length })
        }
      } finally {
        await app.close()
      }
    }

    let created = false
    let granted = false

    try {
      await admin.query('CREATE DATABASE ' + db)
      created = true

      for (const settings of [before, after]) {
        await admin.query(ddl(resolveConfig(settings)[0]!))
      }

      if (rbac) {
        // Opt in only on a disposable server with access management enabled.
        // A loopback port published by Docker can appear as the bridge address inside ClickHouse.
        const peer = (await admin.query(
          'SELECT toString(address) FROM system.processes WHERE query_id = initialQueryID()',
        )).trim()
        if (!/^[a-fA-F0-9:.]+$/.test(peer)) {
          throw new Error('expected_test_peer_ip')
        }
        connection.username = user
        connection.password = randomUUID()
        await admin.query(
          `CREATE USER ${user} IDENTIFIED WITH sha256_password BY '${connection.password}' HOST IP '${peer}'`,
        )
        granted = true
        await admin.query(`GRANT INSERT ON ${db}.* TO ${user}`)
        const writer = createStore(resolveConfig({ ...before, clickhouse: connection.href })[0]!)

        try {
          expect((await writer.query('SELECT currentUser()')).trim()).toBe(user)

          for (const grant of ['CREATE TABLE', 'ALTER TABLE', 'DROP TABLE', 'SELECT']) {
            expect((await writer.query(`CHECK GRANT ${grant} ON ${db}.before`)).trim()).toBe('0')
          }
        } finally {
          await writer.close?.()
        }
      }

      await ingest(before, v1)
      // Mix queued v1 and fresh v2 messages, then replay seven original v1 envelopes.
      await ingest(after, v1.slice(0, 6).concat(v2.slice(6)))
      const expected = v1.map(({ id }, i) => id + '\t' + String(i >= 12)).sort()

      for (const [table, field] of [
        ['before', 'hasResults'],
        ['after', 'found'],
      ] as const) {
        const rows = await admin.query(
          `SELECT event_id, properties['${field}'] FROM ${db}.${table} FINAL ORDER BY event_id FORMAT TabSeparated`,
        )
        expect(rows.trim().split('\n')).toEqual(expected)
      }

      const { completed } = events(current)
      const rate = ratio(count(completed.where({ found: false })), count(completed))
      const query = analytics(resolveConfig(after), () => now)
        .query(rate)
        .last('1d')
      expect((await query.run(admin))[0]?.value).toBeCloseTo(0.12)
    } finally {
      try {
        if (granted) {
          await admin.query('DROP USER ' + user)
        }
      } finally {
        try {
          if (created) {
            await admin.query('DROP DATABASE ' + db + ' SYNC')
          }
        } finally {
          await admin.close?.()
        }
      }
    }
  },
  20000,
)
