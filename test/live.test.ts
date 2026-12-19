import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineChannel, prop } from '../src/channel.js'
import { resolveConfig } from '../src/config.js'
import { createFloven } from '../src/http/index.js'
import type { AppConfig, Config, Store } from '../src/model.js'
import { runSchema } from '../src/schema/index.js'
import { createStore } from '../src/store.js'

const clickhouseUrl = process.env.FLOVEN_TEST_CLICKHOUSE_URL

function search(days: number) {
  return defineChannel('search', {
    retention: { production: `${days}d` },
    events: { search_completed: { hasResults: prop.boolean() } },
  })
}

test.skipIf(!clickhouseUrl)(
  'real ClickHouse schema changes, shared app delivery and reviewed history',
  async () => {
    const url = new URL(clickhouseUrl!)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    ) {
      throw new Error('FLOVEN_TEST_CLICKHOUSE_URL must be a loopback ClickHouse HTTP endpoint')
    }

    const database = 'floven_live_' + randomUUID().replaceAll('-', '')
    const name = (table: 'shop_search' | 'reader_search' | 'shared_search' | 'review_search') =>
      `${database}.${table}`
    const app = (
      days: number,
      table: NonNullable<AppConfig['tables']>['search'],
      path: string,
    ): AppConfig => ({
      database,
      clickhouse: clickhouseUrl!,
      target: 'local',
      tables: { search: table },
      channels: [
        { channel: search(days), route: { path, mode: 'public', acknowledgement: 'written' } },
      ],
    })
    const separate = (days: number): Config => ({
      apps: {
        shop: app(days, 'shop_search', '/shop'),
        reader: app(30, 'reader_search', '/reader'),
      },
    })
    const reviewed = (days: number) => resolveConfig(app(days, 'review_search', '/review'))
    const [shop] = resolveConfig(separate(30))
    const client = createStore(shop!)
    const commands: string[] = []
    const store: Store = {
      ...client,
      async query(sql) {
        commands.push(sql)

        return client.query(sql)
      },
    }
    const dir = await mkdtemp(join(tmpdir(), 'floven-live-'))
    const options = { store: () => store, dir, env: {} }
    let created = false

    try {
      await store.query(`CREATE DATABASE \`${database}\``)
      created = true
      expect((await runSchema('push', resolveConfig(separate(30)), options)).changed).toBe(2)
      const checkNoop = async (bindings: ReturnType<typeof resolveConfig>) => {
        const start = commands.length
        expect((await runSchema('push', bindings, options)).changed).toBe(0)
        expect(commands.slice(start).every((sql) => sql.startsWith('SELECT'))).toBe(true)
      }
      await checkNoop(resolveConfig(separate(30)))

      const [extended] = resolveConfig(separate(45))
      expect(extended?.app).toBe('shop')
      expect((await runSchema('push', [extended!], options)).changed).toBe(1)
      await checkNoop(resolveConfig(separate(45)))
      expect(await store.query(`SHOW CREATE TABLE ${name('shop_search')}`)).toContain(
        'toIntervalDay(45)',
      )
      expect(await store.query(`SHOW CREATE TABLE ${name('reader_search')}`)).toContain(
        'toIntervalDay(30)',
      )
      expect((await runSchema('live-verify', resolveConfig(separate(45)), options)).changed).toBe(0)
      await store.query(`ALTER TABLE ${name('reader_search')} ADD COLUMN marker String`)
      await expect(runSchema('live-verify', resolveConfig(separate(45)), options)).rejects.toThrow(
        /drift/i,
      )

      const table = { name: 'shared_search', shared: true } as const
      const shared: Config = {
        apps: { shop: app(30, table, '/shop'), reader: app(30, table, '/reader') },
      }
      expect((await runSchema('push', resolveConfig(shared), options)).changed).toBe(1)
      const service = createFloven(shared)
      const occurredAt = new Date().toISOString()
      const send = async (path: string, hasResults: boolean) => {
        const response = await service.fetch(
          new Request('https://events.invalid' + path, {
            method: 'POST',
            body: JSON.stringify({
              id: 'same-id',
              event: 'search_completed',
              occurredAt,
              properties: { hasResults },
            }),
          }),
        )
        expect(response.status).toBe(200)
      }

      try {
        await send('/shop', false)
        await send('/reader', true)
        await send('/shop', false)
      } finally {
        await service.close()
      }

      const rows = await store.query(
        `SELECT app_id, event_id, properties['hasResults'] AS result FROM ${name('shared_search')} FINAL ORDER BY app_id FORMAT JSONEachRow`,
      )
      expect(
        rows
          .trim()
          .split('\n')
          .map((row) => JSON.parse(row)),
      ).toEqual([
        { app_id: 'reader', event_id: 'same-id', result: 'true' },
        { app_id: 'shop', event_id: 'same-id', result: 'false' },
      ])

      expect((await runSchema('generate', reviewed(30), options)).changed).toBe(1)
      expect((await runSchema('migrate', reviewed(30), options)).changed).toBe(1)
      expect((await runSchema('generate', reviewed(45), options)).changed).toBe(1)
      expect((await runSchema('migrate', reviewed(45), options)).changed).toBe(1)
      expect((await runSchema('migrate', reviewed(45), options)).changed).toBe(0)
      expect((await runSchema('live-verify', reviewed(45), options)).changed).toBe(0)
      const reviewedDir = join(dir, 'default', database)
      const sqlFile = (await readdir(reviewedDir)).find((file) =>
        file.startsWith('review_search-0001-'),
      )
      expect(sqlFile).toBeDefined()
      await appendFile(join(reviewedDir, sqlFile!), '\n')
      await expect(runSchema('migrate', reviewed(45), options)).rejects.toThrow(/checksum/)
    } finally {
      try {
        if (created) {
          await store.query(`DROP DATABASE \`${database}\` SYNC`)
        }
      } finally {
        await client.close?.()
        await rm(dir, { recursive: true, force: true })
      }
    }
  },
  20_000,
)
