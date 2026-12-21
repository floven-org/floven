// Run with bun. Install Playwright in a separate tools directory and pass its absolute path.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tools = process.env.FLOVEN_PLAYWRIGHT_ROOT
if (!tools) throw new Error('Set FLOVEN_PLAYWRIGHT_ROOT to the absolute directory containing node_modules/playwright')
const require = createRequire(join(tools, 'package.json'))
const { chromium } = require('playwright')
const work = await mkdtemp(join(tmpdir(), 'floven-web-'))
let browser
let server
let receiver

async function verifyWritten(page, url) {
  assert.equal(new URL(url).hostname, '127.0.0.1', 'Use a disposable local ClickHouse')
  const { defineChannel, prop } = await import('../../src/channel.ts')
  const { resolveConfig } = await import('../../src/config.ts')
  const { ddl } = await import('../../src/schema/index.ts')
  const { createFloven } = await import('../../src/http/index.ts')
  const { analytics, count, events } = await import('../../src/metrics/index.ts')
  const { createStore } = await import('../../src/store.ts')
  const database = 'floven_browser_' + crypto.randomUUID().replaceAll('-', '')
  const search = defineChannel('search', {
    version: 2, upgrades: { 1: event => event }, retention: '7d',
    delivery: { batchSize: 1 },
    events: { search_completed: { hasResults: prop.boolean(), count: prop.int({ min: 0, max: 10 }) } },
  })
  const config = { clickhouse: url, database, channels: [search.public('/search', { acknowledgement: 'written' })] }
  const [binding] = resolveConfig(config)
  const store = createStore(binding)
  try {
    await store.query('CREATE DATABASE ' + database)
    await store.query(ddl(binding))
    receiver = createFloven(config)
    const result = await page.evaluate(async occurredAt => {
      const statuses = []
      window.reply = async (_channel, body) => {
        const response = await fetch('/search', { method: 'POST', body, headers: { 'content-type': 'application/json' } })
        statuses.push(response.status)
        if (statuses.length === 1) throw new Error('lost response')
        return httpDelivery(response)
      }
      const first = await client.track(SearchEvents.completed({ id: 'upgrade', occurredAt }, { hasResults: true, count: 1 }))
      const lost = await client.flush()
      const waiting = await store.load()
      window.time += 5000
      const accepted = await client.flush()
      return { first, lost, waiting, accepted, statuses, sent, remaining: await store.load() }
    }, new Date(Date.now() - 60000).toISOString())
    assert.deepEqual(result.statuses, [200, 200])
    assert.deepEqual([result.first, result.lost, result.accepted, result.remaining], ['queued', 0, 1, []])
    assert.equal(result.waiting.length, 1)
    assert.equal(JSON.parse(result.waiting[0].body).version, 1)
    assert.deepEqual(result.sent, [result.waiting[0].body, result.waiting[0].body])
    assert.equal(Number(await store.query('SELECT count() FROM ' + database + '.search FINAL')), 1)
    const metric = await analytics(binding).query(count(events(search).search_completed)).last('1d').run(store)
    assert.equal(metric[0].value, 1)
    console.log('Floven Web v1 to v2, lost written acknowledgement, FINAL and metric PASS')
  } finally {
    await receiver?.close()
    await store.query('DROP DATABASE IF EXISTS ' + database + ' SYNC')
    await store.close?.()
  }
}

try {
  const generation = Bun.spawnSync(['bun', fileURLToPath(new URL('./generate.ts', import.meta.url)), work])
  assert.equal(generation.exitCode, 0, generation.stderr.toString())
  const pkg = fileURLToPath(new URL('../../', import.meta.url))
  const entry = join(work, 'browser.ts')
  await writeFile(entry, `
    import { EventClient, SearchEvents, httpDelivery } from './typescript/client.ts'
    import { createIndexedDBTrackingStore } from ${JSON.stringify(join(pkg, 'src/tracking/indexeddb.ts'))}
    import { createEventQueue } from ${JSON.stringify(join(pkg, 'src/tracking/event-queue.ts'))}
    Object.assign(window, { EventClient, SearchEvents, httpDelivery, createIndexedDBTrackingStore, createEventQueue,
      event: (id) => SearchEvents.completed({ id, occurredAt: '2026-12-18T00:00:00.000Z' },
        { hasResults: false, count: 0 }),
      store: createIndexedDBTrackingStore('search:test:anonymous')
    })
  `)
  const { outputs: [bundle] } = await Bun.build({ entrypoints: [entry] })
  const bytes = await bundle.arrayBuffer()
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (receiver && new URL(request.url).pathname === '/search') return receiver.fetch(request)
      return new URL(request.url).pathname === '/client.js'
        ? new Response(bytes, { headers: { 'content-type': 'application/javascript' } })
        : new Response('<script type="module" src="/client.js"></script>', { headers: { 'content-type': 'text/html' } })
    },
  })
  browser = await chromium.launch({ executablePath: process.env.FLOVEN_CHROME_PATH })
  const context = await browser.newContext()
  const first = await context.newPage()
  const second = await context.newPage()
  const origin = server.url.origin
  await Promise.all([first.goto(origin), second.goto(origin)])
  const cdp = await context.newCDPSession(first)
  await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 524_288 })
  const usage = await cdp.send('Storage.getUsageAndQuota', { origin })
  assert.equal(usage.quota, 524_288)
  const fixture = await Bun.file(new URL('./vectors.json', import.meta.url)).json()
  const matrix = await Bun.file(new URL('./delivery.json', import.meta.url)).json()
  const oldBody = JSON.stringify(fixture.previous, null, 2)
  const queuedAt = Date.parse('2026-12-18T00:00:00.000Z')

  const create = ({ now }) => {
    window.time = now
    window.sent = []
    window.rejected = []
    window.expired = []
    window.reply = async (_channel, _body) => 'accepted'
    window.client = new EventClient({
      queue: createEventQueue(store), maxItems: 3, maxAgeMs: 60_000, now: () => window.time,
      retry: { random: () => 1 },
      onRejected: info => window.rejected.push(info),
      onExpired: count => window.expired.push(count),
      send: async (channel, body) => {
        window.sent.push(body)
        return window.reply(channel, body)
      },
    })
  }

  await Promise.all([first.evaluate(create, { now: queuedAt }), second.evaluate(create, { now: queuedAt })])
  await first.evaluate(({ oldBody, queuedAt }) => store.save([{ channel: 'search', body: oldBody, queuedAt }]),
    { oldBody, queuedAt })
  assert.deepEqual(await Promise.all([
    first.evaluate(id => client.track(event(id)), matrix.offline[1].id),
    second.evaluate(id => client.track(event(id)), matrix.offline[2].id),
  ]), ['queued', 'queued'])
  assert.equal(await second.evaluate(() => client.track(event('overflow'))), 'full')
  const prior = await first.evaluate(() => store.load())
  await first.reload()
  await first.evaluate(create, { now: queuedAt })
  assert.deepEqual(await first.evaluate(() => store.load()), prior)

  // Abort after the write request succeeds. A fulfilled request alone must never acknowledge enqueue.
  await first.evaluate(async () => {
    await store.save((await store.load()).slice(0, 2))
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args)
      request.addEventListener('success', () => this.transaction.abort(), { once: true })
      return request
    }
    try {
      await client.track(event('aborted'))
    } finally {
      IDBObjectStore.prototype.put = put
    }
  }).then(() => assert.fail('aborted transaction was acknowledged'), error => assert.match(String(error), /aborted/))
  assert.deepEqual(await first.evaluate(() => store.load()), prior.slice(0, 2))

  // Enforce a real per-origin Chrome quota and retain both confirmed entries.
  console.log('Floven Web tabs, reload and transaction abort PASS')
  await first.evaluate(async () => {
    const chunks = Array.from({ length: 128 }, () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32768)))))
    await store.save([...await store.load(), { channel: 'search', body: chunks.join(''), queuedAt: time }])
  }).then(() => assert.fail('quota write succeeded'), error => assert.match(String(error), /quota/i))
  await cdp.send('Storage.overrideQuotaForOrigin', { origin })
  assert.deepEqual(await first.evaluate(() => store.load()), prior.slice(0, 2))

  // The first request loses its response, then returns 429, 503 and success. The other tab
  // repeatedly attempts to flush, including while a request is in flight and during backoff.
  console.log('Floven Web quota and prior queue PASS')
  const tail = prior[2]
  assert.equal(await second.evaluate(id => client.track(event(id)), JSON.parse(tail.body).id), 'queued')
  await first.evaluate(retry => {
    let unblock
    const gate = new Promise(resolve => { unblock = resolve })
    window.release = unblock
    window.reply = async (_channel, body) => {
      if (sent.length === 1) {
        await gate
        throw new Error('lost response')
      }
      if (sent.length === 2) return httpDelivery(new Response(null, { status: retry[0].status, headers: { 'Retry-After': retry[0].retryAfter } }))
      if (sent.length === 3) return httpDelivery(new Response(null, { status: retry[1].status }))
      if (JSON.parse(body).id === JSON.parse(window.middle).id) return { decision: 'rejected', status: 422 }
      return httpDelivery(new Response(null, { status: retry[2].status }))
    }
  }, matrix.retry)
  await first.evaluate(body => { window.middle = body }, prior[1].body)
  const firstFlush = first.evaluate(() => client.flush())
  await first.waitForFunction(() => sent.length === 1)
  const secondFlush = second.evaluate(() => client.flush())
  assert.equal(await second.evaluate(() => sent.length), 0)
  await first.evaluate(() => release())
  assert.deepEqual(await Promise.all([firstFlush, secondFlush]), [0, 0])
  for (const [elapsed, attempts, accepted] of [[4_999, 1, 0], [5_000, 2, 0], [14_999, 2, 0],
    [15_000, 3, 0], [34_999, 3, 0], [35_000, 6, 2]]) {
    await second.evaluate(value => { window.time = value }, queuedAt + elapsed)
    assert.equal(await first.evaluate(async value => {
      window.time = value
      return client.flush()
    }, queuedAt + elapsed), accepted)
    assert.equal(await first.evaluate(() => sent.length), attempts)
    assert.equal(await second.evaluate(() => client.flush()), 0)
  }
  assert.deepEqual(await first.evaluate(() => sent), [oldBody, oldBody, oldBody, oldBody, prior[1].body, tail.body])
  assert.deepEqual(await first.evaluate(() => rejected), [{ channel: 'search', status: 422 }])
  assert.deepEqual(await second.evaluate(() => store.load()), [])
  assert.equal(await first.evaluate(() => client.track(event('expire'))), 'queued')
  await first.evaluate(() => { window.time += 60_000 })
  assert.equal(await first.evaluate(() => client.flush()), 0)
  assert.deepEqual(await first.evaluate(() => expired), [1])

  // Fail erasure after committing the marker, then restart under the same scope.
  assert.equal(await first.evaluate(() => client.track(event('revoke'))), 'queued')
  await first.evaluate(async () => {
    store.save = async () => { throw new Error('erase failed') }
    await client.setConsent(false)
  }).then(() => assert.fail('failed purge was acknowledged'), error => assert.match(String(error), /erase failed/))
  assert.equal(await second.evaluate(() => client.flush()), 0)
  await first.reload()
  await first.evaluate(create, { now: queuedAt + 95_000 })
  assert.equal(await first.evaluate(() => client.flush()), 0)
  assert.equal(await first.evaluate(() => client.track(event('denied'))), 'denied')
  assert.equal(await first.evaluate(async () => (await store.load()).length), 1)
  await first.evaluate(() => client.setConsent(true))
  assert.deepEqual(await first.evaluate(() => store.load()), [])
  assert.deepEqual(await first.evaluate(() => sent), [])
  if (process.env.FLOVEN_TEST_CLICKHOUSE_URL) await verifyWritten(first, process.env.FLOVEN_TEST_CLICKHOUSE_URL)
  console.log(`Floven Web PASS (Chrome ${browser.version()}, Playwright ${require('playwright/package.json').version})`)
} finally {
  await browser?.close()
  server?.stop()
  await rm(work, { force: true, recursive: true })
}
