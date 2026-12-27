import { createHash, timingSafeEqual } from 'node:crypto'
import { prepareRow } from '../channel.js'
import { resolveConfig } from '../config.js'
import type { WriterOptions } from '../delivery.js'
import { BatchWriter, BufferedIngest } from '../delivery.js'
import type { Binding, Config, Route, Row, Store } from '../model.js'
import type { Journal, JournalFactory } from '../wal.js'
import { createStore } from '../store.js'
import { rejectionCodes, Rejections, type RejectionOptions } from './rejections.js'
import { replay, type ReplaySelection } from './replay.js'

export type { Rejection, RejectionCode, RejectionOptions, RejectionSample, EventReason, SampleOptions } from './rejections.js'
export type { QuarantineOptions, QuarantineStore, ReplaySelection } from './replay.js'

/** Runtime-supplied peer address hooks for rate limiting. */
export interface RequestContext {
  clientAddress?: string
  requestIP?(request: Request): { address: string } | null
}

/** Optional store factory, clock, logger, and DLQ overrides for `createFloven`. */
export interface FlovenOptions extends WriterOptions, RejectionOptions {
  journal?: JournalFactory
  store?: (binding: Binding) => Store
  now?: () => Date
}

function json(status: number, body: unknown, headers?: Headers) {
  return Response.json(body, { status, headers })
}

function tokenDigest(token: string) {
  return createHash('sha256').update(token).digest()
}

function allowsBearer(header: string | null, expected: Buffer) {
  const match = /^Bearer ([^\s,]+)$/i.exec(header ?? '')

  return match !== null && timingSafeEqual(tokenDigest(match[1]!), expected)
}

class RateLimiter {
  private start = performance.now()
  private readonly clients = new Map<string, number>()

  constructor(private readonly limit: number) {}

  check(client: string): number | undefined {
    const now = performance.now()
    if (now - this.start >= 60_000) {
      this.start = now
      this.clients.clear()
    }
    const used = this.clients.get(client) ?? 0
    if (used >= this.limit || (used === 0 && this.clients.size >= 10_000)) {
      return Math.max(1, Math.ceil((this.start + 60_000 - now) / 1000))
    }
    this.clients.set(client, used + 1)
  }
}

function clientAddress(req: Request, route: Route, context?: RequestContext): string {
  const direct = context?.clientAddress ?? context?.requestIP?.(req)?.address
  const forwarded = route.trustProxy ? req.headers.get('x-forwarded-for') : null
  // The trusted edge appends the nearest upstream address to this header.
  const candidate = forwarded?.slice(forwarded.lastIndexOf(',') + 1).trim() || direct

  return candidate && /^[\da-f:.]{1,64}$/i.test(candidate) ? candidate.toLowerCase() : 'unknown'
}

class BodyTooLarge extends Error {}

class BodyTimeout extends Error {}

async function readJSON(req: Request, limit: number, timeoutMs: number): Promise<unknown> {
  const length = req.headers.get('content-length')
  if (length !== null && /^\d+$/.test(length) && Number(length) > limit) {
    void req.body?.cancel().catch(() => {})
    throw new BodyTooLarge()
  }
  if (!req.body) {
    throw new SyntaxError()
  }
  const reader = req.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const chunks: string[] = []
  let total = 0
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void reader.cancel().catch(() => {})
  }, timeoutMs)

  try {
    for (;;) {
      const chunk = await reader.read()
      if (timedOut) {
        throw new BodyTimeout()
      }
      if (chunk.done) {
        break
      }
      total += chunk.value.byteLength
      if (total > limit) {
        throw new BodyTooLarge()
      }
      chunks.push(decoder.decode(chunk.value, { stream: true }))
    }

    chunks.push(decoder.decode())

    return JSON.parse(chunks.join('')) as unknown
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    clearTimeout(timer)
    reader.releaseLock()
  }
}

function eventList(input: unknown): unknown[] {
  if (Array.isArray(input)) {
    return input
  }
  if (typeof input === 'object' && input !== null && Object.hasOwn(input, 'events')) {
    const { events } = input as { events: unknown }

    return Object.keys(input).length === 1 && Array.isArray(events) ? events : []
  }

  return [input]
}

class Endpoint {
  private readonly limiter: RateLimiter
  private readonly token?: Buffer
  private readonly origins: Set<string>
  private readonly acknowledgement: NonNullable<Route['acknowledgement']>
  private pendingReads = 0

  constructor(
    readonly binding: Binding,
    private readonly queue: BufferedIngest,
    private readonly route: Route,
    private readonly now: () => Date,
    private readonly rejections: Rejections,
    private readonly journal?: Journal,
  ) {
    this.limiter = new RateLimiter(route.rateLimit ?? 60)
    this.token = route.mode === 'bearer' && route.token ? tokenDigest(route.token) : undefined
    this.origins = new Set(route.origins)
    this.acknowledgement = route.acknowledgement ?? (route.mode === 'bearer' ? 'written' : 'queued')
  }

  readonly fetch = async (req: Request, context?: RequestContext): Promise<Response> => {
    const origin = req.headers.get('origin')
    const headers = new Headers({ vary: 'Origin' })
    if (origin && this.origins.has(origin)) {
      headers.set('Access-Control-Allow-Origin', origin)
      headers.set('Access-Control-Expose-Headers', 'Retry-After')
    }
    if (origin && !this.origins.has(origin)) {
      // Allow ordinary same-origin POSTs without configuring a CORS origin.
      if (this.route.origins !== undefined || origin !== new URL(req.url).origin) {
        return json(403, { code: 'origin_denied' }, headers)
      }
    }
    if (req.method === 'OPTIONS' && origin) {
      const method = req.headers.get('Access-Control-Request-Method')
      const requested = (req.headers.get('Access-Control-Request-Headers') ?? '')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean)
      const allowed =
        this.route.mode === 'bearer' ? ['content-type', 'authorization'] : ['content-type']
      if (method !== 'POST' || requested.some((value) => !allowed.includes(value))) {
        return json(403, { code: 'preflight_denied' }, headers)
      }
      headers.set('Access-Control-Allow-Methods', 'POST')
      headers.set('Access-Control-Allow-Headers', allowed.join(', '))
      headers.set('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')

      return new Response(null, { status: 204, headers })
    }
    if (req.method !== 'POST') {
      headers.set('Allow', 'POST, OPTIONS')

      return json(405, { code: 'method_not_allowed' }, headers)
    }
    if (
      this.route.mode === 'bearer' &&
      (!this.token || !allowsBearer(req.headers.get('authorization'), this.token))
    ) {
      headers.set('WWW-Authenticate', 'Bearer')

      return json(401, { code: 'unauthorized' }, headers)
    }

    const retryAfter = this.limiter.check(clientAddress(req, this.route, context))
    if (retryAfter !== undefined) {
      headers.set('Retry-After', String(retryAfter))

      return json(429, { code: 'rate_limited' }, headers)
    }

    const writer = this.queue.writer
    if (!(this.journal ?? this.queue).available() || this.pendingReads >= Math.min(writer.settings.capacity, 64)) {
      writer.metrics.backpressure++

      return json(503, { code: 'unavailable' }, headers)
    }
    this.pendingReads++
    let input: unknown

    try {
      input = await readJSON(req, this.route.bodyLimit ?? 65_536, writer.settings.timeoutMs)
    } catch (error) {
      if (error instanceof BodyTimeout) {
        return json(408, { code: 'body_timeout' }, headers)
      }
      if (error instanceof BodyTooLarge) {
        return json(413, { code: 'body_too_large' }, headers)
      }

      this.rejections.record('invalid_json')

      return json(422, { code: 'invalid_json' }, headers)
    } finally {
      this.pendingReads--
    }

    const events = eventList(input)
    if (events.length === 0 || events.length > (this.route.maxEvents ?? 100)) {
      writer.metrics.rejected += events.length

      this.rejections.record('invalid_event_count', events.length)

      return json(422, { code: 'invalid_event_count' }, headers)
    }
    const rows: Row[] = []
    const now = this.now()

    for (const [index, event] of events.entries()) {
      try {
        // A custom parser may mutate its input. Retain only the original wire item for quarantine.
        rows.push(await prepareRow(this.binding, this.rejections.capture ? structuredClone(event) : event, now))
      } catch (error) {
        writer.metrics.rejected += events.length

        this.rejections.record('invalid_event', events.length, index, events[index], error)

        return json(422, { code: 'invalid_event', index }, headers)
      }
    }

    if (this.acknowledgement === 'durable') {
      if (!this.journal?.accept(rows)) {
        writer.metrics.backpressure++

        return json(503, { code: 'unavailable' }, headers)
      }

      return json(202, { accepted: rows.length, durable: true }, headers)
    }
    const request = this.queue.enqueue(rows, this.acknowledgement)
    if (!request.accepted) {
      return json(503, { code: 'unavailable' }, headers)
    }
    if (this.acknowledgement === 'queued') {
      return json(202, { accepted: rows.length }, headers)
    }

    const outcomes = await request.completion
    if (outcomes.some((result) => result.status === 'unavailable')) {
      return json(503, { code: 'unavailable' }, headers)
    }
    const index = outcomes.findIndex((result) => result.status === 'rejected')
    if (index >= 0) {
      for (const [rejectedIndex, outcome] of outcomes.entries()) {
        if (outcome.status === 'rejected') {
          writer.deadLetter(outcome.reason)
          this.rejections.record('invalid_row', events.length, rejectedIndex, events[rejectedIndex])
        }
      }

      return json(422, { code: 'invalid_row', index }, headers)
    }

    return json(200, { written: rows.length }, headers)
  }
}

type Handler = (request: Request, context?: RequestContext) => Promise<Response>

type Work = { priority: number; run: () => void }

class Scheduler {
  private pending: Work[] = []

  dispatch(priority: number, run: () => void) {
    this.pending.push({ priority, run })
    if (this.pending.length === 1) {
      setTimeout(() => this.start(), 0)
    }
  }

  private start() {
    const pending = this.pending
    this.pending = []
    pending.sort((a, b) => b.priority - a.priority).forEach((work) => work.run())
  }
}

const operations = new Set(['/health', '/livez', '/ready', '/readyz', '/metrics'])
const metrics = [
  ['accepted', 'accepted_events_total', 'counter'],
  ['rejected', 'rejected_events_total', 'counter'],
  ['written', 'written_events_total', 'counter'],
  ['lost', 'lost_events_total', 'counter'],
  ['backpressure', 'backpressure_total', 'counter'],
  ['storageFailures', 'storage_failures_total', 'counter'],
  ['queued', 'queued_events', 'gauge'],
] as const

function prometheus(entries: { writer: BatchWriter; rejections: Rejections; journal?: Journal }[]) {
  const writers = entries.map(entry => entry.writer)
  const lines = metrics.flatMap(([key, name, kind]) => [
    `# TYPE floven_${name} ${kind}`,
    ...writers.map(({ binding, metrics }) => {
      const labels = `app=${JSON.stringify(binding.app)},channel=${JSON.stringify(binding.channel.name)}`

      return `floven_${name}{${labels}} ${metrics[key]}`
    }),
  ])

  const journalEntries = entries
    .filter((entry): entry is typeof entry & { journal: Journal } => Boolean(entry.journal))
    .map(({ writer: { binding }, journal }) => ({ binding, stats: journal.stats() }))
  if (journalEntries.length) {
    const keys = Object.keys(journalEntries[0]!.stats) as (keyof ReturnType<Journal['stats']>)[]

    for (const key of keys) {
      for (const { binding, stats } of journalEntries) {
        lines.push(`floven_journal_${key}{app="${binding.app}",channel="${binding.channel.name}"} ${stats[key]}`)
      }
    }
  }

  lines.push('# TYPE floven_http_422_total counter')

  for (const { writer: { binding }, rejections } of entries) {
    const labels = `app="${binding.app}",channel="${binding.channel.name}"`

    for (const code of rejectionCodes) {
      lines.push(`floven_http_422_total{${labels},code="${code}"} ${rejections.counts[code]}`)
    }
  }

  const counters = {
    dropped: 'rejection_notifications_dropped', errors: 'rejection_notification_errors',
    saved: 'quarantine_saved', limited: 'quarantine_limited', failed: 'quarantine_errors',
  } as const

  for (const key of Object.keys(counters) as (keyof typeof counters)[]) {
    const name = `floven_${counters[key]}_total`
    lines.push(`# TYPE ${name} counter`)

    for (const { writer: { binding }, rejections } of entries) {
      lines.push(`${name}{app="${binding.app}",channel="${binding.channel.name}"} ${rejections.stats[key]}`)
    }
  }

  return new Response(lines.join('\n') + '\n', {
    headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' },
  })
}

function checkStore(writer: BatchWriter): () => Promise<boolean> {
  let pending: Promise<boolean> | undefined

  return () => {
    pending ??= Promise.resolve()
      .then(() => writer.store.ping())
      .catch(() => false)
      .finally(() => {
        pending = undefined
      })

    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), writer.settings.timeoutMs)
      void pending!.then((ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
    })
  }
}

/** Creates a Web-standard HTTP handler serving configured channel routes, health probes, and Prometheus metrics. */
export function createFloven(config: Config, options: FlovenOptions = {}) {
  const bindings: Binding[] = resolveConfig(config)
  const routes = new Map<string, Handler>()
  const now = options.now ?? (() => new Date())
  const scheduler = new Scheduler()
  if (!options.journal && bindings.some(b => b.route?.acknowledgement === 'durable')) {
    throw new Error('durable_requires_journal')
  }
  const cleanup: (() => void)[] = []

  function initialize(binding: Binding) {
    const writer = new BatchWriter(binding, (options.store ?? createStore)(binding), options)
    cleanup.push(() => {
      void writer.close()
    })
    const journal = binding.route?.acknowledgement === 'durable' ? options.journal!(writer, now) : undefined
    if (journal) {
      cleanup.push(() => {
        void journal.close()
      })
    }
    const queue = new BufferedIngest(writer, (run) =>
      scheduler.dispatch(writer.settings.priority, run),
    )
    const rejections = new Rejections(binding, options, now)
    cleanup.push(() => rejections.close())
    const endpoint = binding.route ? new Endpoint(binding, queue, binding.route, now, rejections, journal) : undefined
    if (binding.route && endpoint) {
      routes.set(binding.route.path, endpoint.fetch)
    }

    return { binding, writer, queue, endpoint, rejections, journal, check: checkStore(writer) }
  }

  let entries: ReturnType<typeof initialize>[]

  try {
    entries = bindings.map(initialize)
  } catch (error) {
    cleanup.forEach(close => close())
    throw error
  }

  entries.sort((a, b) => b.writer.settings.priority - a.writer.settings.priority)
  let closing: Promise<void> | undefined
  const fetch: Handler = async (req, context) => {
    const path = new URL(req.url).pathname
    if (operations.has(path)) {
      if (req.method !== 'GET') {
        return json(405, { code: 'method_not_allowed' }, new Headers({ Allow: 'GET' }))
      }
      if (path === '/health' || path === '/livez') {
        return json(200, { status: 'ok' })
      }
      if (path === '/metrics') {
        return prometheus(entries)
      }
      if (closing) {
        return json(503, { status: 'draining' })
      }
      const targets = await Promise.all(
        entries.map(async ({ binding, check, journal }) => ({
          app: binding.app,
          channel: binding.channel.name,
          ready: journal ? journal.available() : await check(),
        })),
      )
      const ready = !closing && targets.every((target) => target.ready)

      return json(ready ? 200 : 503, { status: ready ? 'ok' : 'unavailable', targets })
    }
    const route = routes.get(path)

    return route ? route(req, context) : json(404, { code: 'not_found' })
  }

  return {
    fetch,
    route(app: string, channel: string): Handler {
      const endpoint = entries.find(
        ({ binding }) => binding.app === app && binding.channel.name === channel,
      )?.endpoint
      if (!endpoint) {
        throw new Error('No configured route for app and channel')
      }

      return endpoint.fetch
    },
    rejectionSamples(app: string, channel: string) {
      return entries.find(e => e.binding.app === app && e.binding.channel.name === channel)?.rejections.read() ?? []
    },
    async replay(selection: ReplaySelection) {
      const entry = entries.find(e => e.binding.app === selection.app && e.binding.channel.name === selection.channel)
      if (!entry || !options.quarantine || closing) {
        throw new Error('quarantine_unavailable')
      }
      await entry.rejections.flush()

      return replay(options.quarantine.store, entry.writer, selection, now)
    },
    async flush(): Promise<void> {
      await Promise.all(entries.flatMap(({ queue, rejections, journal }) => [(journal ?? queue).flush(), rejections.flush()]))
    },
    close(): Promise<void> {
      return (closing ??= Promise.all(entries.map(async ({ queue, rejections, journal }) => {
        await (journal ?? queue).close()
        await rejections.flush()
        rejections.close()
      })).then(() => {}))
    },
  }
}
