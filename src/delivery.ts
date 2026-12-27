import type { Binding, DeadLetter, Logger, Row, Store } from './model.js'

/** Categorized reason for an unsuccessful batch or row write. */
export type WriteFailure = 'row' | 'transient' | 'permanent' | 'unknown' | 'deadline' | 'circuit'

/** Per-row outcome returned by `BatchWriter.write`. */
export type WriteResult =
  { status: 'written' } | { status: 'rejected' | 'unavailable'; reason: WriteFailure }

/** Optional logger, dead-letter hook, and shutdown deadline for `BatchWriter`. */
export type WriterOptions = {
  logger?: Logger
  dlq?: (entry: DeadLetter) => void | Promise<void>
  shutdownMs?: number
}

type Metrics = {
  accepted: number
  rejected: number
  written: number
  lost: number
  backpressure: number
  storageFailures: number
  queued: number
}

const unavailable = (reason: WriteFailure): WriteResult => ({ status: 'unavailable', reason })
const written: WriteResult = { status: 'written' }

function failureKind(error: unknown): WriteFailure {
  const kind = (error as { kind?: unknown } | null)?.kind
  if (kind === 'row' || kind === 'transient' || kind === 'permanent') {
    return kind
  }

  return 'unknown'
}

function until<T>(promise: Promise<T>, ms: number, fallback: T, signal?: AbortSignal): Promise<T> {
  if (ms <= 0 || signal?.aborted) {
    void promise.catch(() => {})

    return Promise.resolve(fallback)
  }

  return new Promise((resolve) => {
    const finish = (value: T) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve(value)
    }
    const abort = () => finish(fallback)
    const timer = setTimeout(abort, ms)
    signal?.addEventListener('abort', abort, { once: true })
    void promise.then(finish, abort)
  })
}

/** Writes row batches to ClickHouse with retries, circuit breaking, and row-error splitting. */
export class BatchWriter {
  readonly metrics: Metrics = {
    accepted: 0,
    rejected: 0,
    written: 0,
    lost: 0,
    backpressure: 0,
    storageFailures: 0,
    queued: 0,
  }
  readonly settings: Required<NonNullable<Binding['channel']['delivery']>>
  private failures = 0
  private reopenAt = 0
  private probing = false
  private unconfirmed = 0
  private paused = false
  private readonly shutdown = new AbortController()
  private closing?: Promise<void>

  constructor(
    readonly binding: Binding,
    readonly store: Store,
    private readonly options: WriterOptions = {},
  ) {
    this.settings = {
      capacity: 10_000,
      batchSize: 250,
      flushIntervalMs: 100,
      retries: 3,
      baseDelayMs: 50,
      timeoutMs: 5_000,
      circuitThreshold: 3,
      circuitCooldownMs: 1_000,
      maxSplits: 32,
      priority: 0,
      adaptive: true,
      ...binding.channel.delivery,
    }
  }

  /** Returns `true` when the writer is unpaused, closed-circuit, and has no timed-out in-flight writes. */
  available(): boolean {
    return (
      !this.paused && !this.probing && this.unconfirmed === 0 && performance.now() >= this.reopenAt
    )
  }

  /** Inserts a batch of rows and returns one delivery outcome per input row. */
  async write(rows: readonly Row[], canSend?: () => boolean): Promise<WriteResult[]> {
    if (rows.length === 0) {
      return []
    }
    if (!this.available()) {
      return rows.map(() => unavailable('circuit'))
    }
    if (this.reopenAt > 0) {
      this.probing = true
    }
    const deadline = performance.now() + this.settings.timeoutMs
    const limits = { splits: this.settings.maxSplits, canSend }

    try {
      return await this.insert(rows, deadline, limits)
    } finally {
      this.probing = false
    }
  }

  private async insert(
    rows: readonly Row[],
    deadline: number,
    limits: { splits: number; canSend?: () => boolean },
  ): Promise<WriteResult[]> {
    const signal = this.shutdown.signal

    for (let attempt = 0; attempt <= this.settings.retries; attempt++) {
      const remaining = deadline - performance.now()
      if (remaining <= 0 || signal.aborted) {
        if (attempt > 0 && !signal.aborted) {
          this.noteStoreFailure('deadline')
        }

        return rows.map(() => unavailable('deadline'))
      }
      if (limits.canSend && !limits.canSend()) {
        return rows.map(() => unavailable('deadline'))
      }
      let settled = false
      const request = Promise.resolve()
        .then(async () => {
          await this.store.insert([...rows])

          return 'written' as const
        })
        .catch(failureKind)
        .finally(() => {
          settled = true
        })
      const reason = await until(request, remaining, 'deadline', signal)
      if (!settled) {
        this.unconfirmed++
        void request.finally(() => {
          this.unconfirmed--
        })
      }
      if (reason === 'written') {
        this.failures = 0
        this.reopenAt = 0
        this.metrics.written += rows.length

        return rows.map(() => written)
      }
      this.metrics.storageFailures++
      this.report(reason)
      if (reason === 'row') {
        if (rows.length === 1) {
          return [{ status: 'rejected', reason }]
        }
        if (limits.splits > 0) {
          limits.splits--
          const middle = Math.ceil(rows.length / 2)
          const left = await this.insert(rows.slice(0, middle), deadline, limits)
          const failure = left.find(
            (result) => result.status === 'unavailable' && result.reason !== 'row',
          )
          if (failure) {
            return [...left, ...rows.slice(middle).map(() => failure)]
          }
          const right = await this.insert(rows.slice(middle), deadline, limits)

          return [...left, ...right]
        }

        return rows.map(() => unavailable('row'))
      }
      if (reason !== 'transient' || attempt === this.settings.retries) {
        this.noteStoreFailure(reason)

        return rows.map(() => unavailable(reason))
      }
      const delay = this.settings.baseDelayMs * 2 ** Math.min(attempt, 20) * (0.5 + Math.random())
      if (delay >= deadline - performance.now()) {
        this.noteStoreFailure('deadline')

        return rows.map(() => unavailable('deadline'))
      }
      await until(new Promise<undefined>(() => {}), delay, undefined, signal)
    }

    return rows.map(() => unavailable('unknown'))
  }

  private noteStoreFailure(reason: WriteFailure) {
    this.failures++
    if (reason === 'permanent' || this.failures >= this.settings.circuitThreshold || this.probing) {
      this.reopenAt = performance.now() + this.settings.circuitCooldownMs
    }
  }

  private report(reason: WriteFailure) {
    const fields = { app: this.binding.app, channel: this.binding.channel.name, reason }

    try {
      this.options.logger?.warn('Floven storage write failed', fields)
    } catch {
      /* Logging is best effort. */
    }
  }

  /** Emits a payload-free dead-letter entry for the current app and channel. */
  deadLetter(reason: WriteFailure) {
    const entry: DeadLetter = { app: this.binding.app, channel: this.binding.channel.name, reason }

    try {
      void Promise.resolve(this.options.dlq?.(entry)).catch(() => {})
    } catch {
      /* Reporting cannot affect acknowledgement. */
    }
  }

  /** Pauses new writes, aborts active retries, and closes the underlying store within `timeoutMs`. */
  close(timeoutMs = this.shutdownMs): Promise<void> {
    this.paused = true
    this.shutdown.abort()

    return (this.closing ??= until(
      Promise.resolve().then(() => this.store.close?.()),
      timeoutMs,
      undefined,
    ))
  }

  get shutdownMs(): number {
    return this.options.shutdownMs ?? 5_000
  }
}

type Entry = { row: Row; bestEffort: boolean; finish: (result: WriteResult) => void }

/** Bounded in-memory queue that batches rows into a `BatchWriter` with backpressure and graceful drain. */
export class BufferedIngest {
  private pending: Entry[] = []
  private active: Entry[] = []
  private timer?: ReturnType<typeof setTimeout>
  private worker?: Promise<void>
  private scheduled = false
  private closing?: Promise<void>
  private accepting = true
  private batchSize: number

  constructor(
    readonly writer: BatchWriter,
    private readonly schedule: (run: () => void) => void = (run) => run(),
  ) {
    this.batchSize = writer.settings.batchSize
  }

  /** Queues rows atomically if capacity and circuit state allow, returning a completion promise for those rows. */
  enqueue(
    rows: readonly Row[],
    acknowledgement: 'queued' | 'written',
  ): { accepted: false } | { accepted: true; completion: Promise<WriteResult[]> } {
    const { metrics, settings } = this.writer
    if (
      !this.accepting ||
      !this.writer.available() ||
      rows.length + metrics.queued > settings.capacity
    ) {
      metrics.backpressure++
      metrics.rejected += rows.length

      return { accepted: false }
    }
    metrics.accepted += rows.length
    metrics.queued += rows.length
    const completion = Promise.all(
      rows.map(
        (row) =>
          new Promise<WriteResult>((finish) => {
            this.pending.push({ row, finish, bestEffort: acknowledgement === 'queued' })
          }),
      ),
    )
    if (this.pending.length >= this.batchSize) {
      this.clearTimer()
      this.scheduleFlush()
    } else if (this.pending.length > 0 && !this.timer && !this.worker && !this.scheduled) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.scheduleFlush()
      }, settings.flushIntervalMs)
    }

    return { accepted: true, completion }
  }

  /** Returns `true` when the queue accepts new rows. */
  available(): boolean {
    return (
      this.accepting &&
      this.writer.available() &&
      this.writer.metrics.queued < this.writer.settings.capacity
    )
  }

  /** Drains all currently queued batches to the writer. */
  flush(): Promise<void> {
    this.clearTimer()

    return (this.worker ??= this.drain())
  }

  /** Stops accepting new rows, drains pending batches within the shutdown deadline, and closes the writer. */
  close(): Promise<void> {
    this.accepting = false

    return (this.closing ??= this.finishClosing())
  }

  private async finishClosing() {
    const deadline = performance.now() + this.writer.shutdownMs
    const drained = await until(
      this.flush().then(() => true),
      this.writer.shutdownMs,
      false,
    )
    if (!drained) {
      const remaining = [...this.active, ...this.pending]
      this.active = []
      this.pending = []
      this.finish(
        remaining,
        remaining.map(() => unavailable('deadline')),
      )
    }
    await this.writer.close(deadline - performance.now())
  }

  private async drain() {
    // Defer entry so an empty drain also clears the worker after assignment.
    await Promise.resolve()

    try {
      while (this.pending.length > 0) {
        const batch = this.pending.splice(0, this.batchSize)
        this.active = batch
        const results = await this.writer.write(batch.map((entry) => entry.row))
        if (this.active !== batch) {
          return
        }
        this.active = []
        this.finish(batch, results)
        if (this.writer.settings.adaptive) {
          this.batchSize = results.every((result) => result.status === 'written')
            ? Math.min(this.writer.settings.batchSize, this.batchSize * 2)
            : Math.max(1, Math.floor(this.batchSize / 2))
        }
      }
    } finally {
      this.worker = undefined
    }
  }

  private finish(entries: Entry[], results: WriteResult[]) {
    this.writer.metrics.queued -= entries.length
    entries.forEach((entry, index) => {
      const result = results[index] ?? unavailable('unknown')
      if (result.status === 'rejected') {
        this.writer.metrics.rejected++
      }
      if (result.status !== 'written' && entry.bestEffort) {
        this.writer.metrics.lost++
        this.writer.deadLetter(result.reason)
      }
      entry.finish(result)
    })
  }

  private scheduleFlush() {
    if (this.scheduled || this.worker) {
      return
    }
    this.scheduled = true
    this.schedule(() => {
      this.scheduled = false
      void this.flush()
    })
  }

  private clearTimer() {
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
