import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { defaultForColumn } from './column-default.js'
import { location } from './config.js'
import type { BatchWriter, WriteResult } from './delivery.js'
import type { Row } from './model.js'
import { openSpool } from './wal-storage.js'

export interface JournalOptions {
  directory: string
  /** Main database cap per app/channel, excluding transient SQLite rollback space. */
  maxBytes: number
  ttlMs: number
}

type Batch = { version: 1; target: string; added: number; expires: number; rows: Row[] }

const day = 86_400_000

function open(writer: BatchWriter, clock: () => Date, options: JournalOptions) {
  const binding = writer.binding
  const { channel, app, retentionClass = 'production' } = binding
  if (channel.row) {
    throw new Error('durable_requires_default_mapper')
  }
  const description = channel.describe()
  const target = createHash('sha256').update(JSON.stringify([
    app, location(binding), binding.target, binding.shared, retentionClass, description, channel.schema,
  ])).digest('hex')
  const retention = channel.retention[retentionClass]! * day
  const now = () => clock().getTime()
  const pending = new Map<number, { added: number; next: number }>()
  const counters = {
    retries_total: 0, errors_total: 0, full_total: 0, expired_total: 0,
    rejected_total: 0, permanent_errors_total: 0,
  }
  const db = openSpool(options.directory, app + '.' + channel.name, options.maxBytes)
  let sequence = 0
  let stopped = false
  let blocked = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let worker: Promise<void> | undefined

  function read(id: number): Batch {
    const batch = JSON.parse(db.read(id)) as Batch
    if (batch.version !== 1 || batch.target !== target) {
      throw new Error('journal_target_or_contract_mismatch')
    }

    return batch
  }

  try {
    for (const id of db.ids()) {
      const batch = read(id)
      sequence = id
      pending.set(id, { added: batch.added, next: 0 })
      writer.metrics.queued += batch.rows.length
    }
  } catch (error) {
    db.close()
    throw error
  }

  function schedule(delay = writer.settings.flushIntervalMs) {
    if (!timer && !worker && !stopped && !blocked && pending.size) {
      timer = setTimeout(() => {
        void flush()
      }, delay)
      timer.unref?.()
    }
  }

  function accept(rows: Row[]) {
    if (stopped || blocked) {
      return false
    }
    const added = now()
    const batch: Batch = { version: 1, target, added, expires: added + options.ttlMs, rows }
    const id = ++sequence

    try {
      db.save(id, JSON.stringify(batch))
    } catch (error) {
      counters.errors_total++
      if (/full|space/i.test(String(error))) {
        counters.full_total++
      } else {
        // An ambiguous commit needs a fresh integrity check and index rebuild.
        blocked = true
      }

      return false
    }

    pending.set(id, { added, next: 0 })
    writer.metrics.accepted += rows.length
    writer.metrics.queued += rows.length
    schedule()

    return true
  }

  // Reapply only age limits. Masked and hashed fields are already in storage form.
  function expire(batch: Batch) {
    const time = now()
    const deadline = Math.min(batch.expires, batch.added + options.ttlMs)
    let next = deadline
    let changed = batch.expires !== deadline
    batch.expires = deadline
    batch.rows = batch.rows.filter(row => {
      const start = Date.parse(row.occurred_at)
      const until = Math.min(deadline, start + retention)
      if (!(time < until)) {
        return false
      }
      next = Math.min(next, until)

      for (const [key, field] of Object.entries(description.events[row.event_name] ?? {})) {
        if (!field.maxAgeAtIngestDays) {
          continue
        }
        const limit = start + field.maxAgeAtIngestDays * day
        if (time < limit) {
          next = Math.min(next, limit)
        } else {
          const type = channel.storage?.columns?.[key]
          if (type) {
            const value = defaultForColumn(type)
            if (JSON.stringify(row[key]) !== JSON.stringify(value)) {
              row[key] = value
              changed = true
            }
          } else if (Object.hasOwn(row.properties, key)) {
            delete row.properties[key]
            changed = true
          }
        }
      }

      return true
    })

    return { next, changed }
  }

  type Part = { id: number; batch: Batch; expired: number; changed: boolean; next: number }

  function finish(part: Part, results: WriteResult[] = []) {
    const { id, batch, expired, changed, next } = part
    const rejected = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    const original = batch.rows.length + expired
    if (results.length) {
      batch.rows = batch.rows.filter((_, index) => results[index]?.status === 'unavailable')
    }
    if (changed || original !== batch.rows.length) {
      db.save(id, batch.rows.length ? JSON.stringify(batch) : undefined)
    }
    pending.get(id)!.next = next
    if (!batch.rows.length) {
      pending.delete(id)
    }
    writer.metrics.queued -= original - batch.rows.length
    counters.expired_total += expired
    counters.rejected_total += rejected.length
    writer.metrics.lost += expired + rejected.length
    writer.metrics.rejected += rejected.length

    for (const reason of rejected) {
      writer.deadLetter(reason)
    }
  }

  // Coalesce small requests for ClickHouse while retaining independent atomic receipts.
  async function deliver(parts: Part[]) {
    const rows = parts.flatMap(part => part.batch.rows)
    const deadline = parts.reduce((min, part) => Math.min(min, part.next), Infinity)
    const results = await writer.write(rows, () => now() < deadline)
    let offset = 0

    for (const part of parts) {
      const end = offset + part.batch.rows.length
      finish(part, results.slice(offset, end))
      offset = end
    }

    if (results.some(r => r.status === 'unavailable')) {
      counters.retries_total++
      if (results.some(r => r.status === 'unavailable' && r.reason === 'permanent')) {
        counters.permanent_errors_total++
      }

      return true
    }

    return false
  }

  let through = 0

  async function drain() {
    let offline = false
    let parts: Part[] = []
    let size = 0

    for (const [id, item] of pending) {
      if (stopped || blocked || id > through) {
        break
      }
      if (offline && item.next > now()) {
        continue
      }
      const batch = read(id)
      const count = batch.rows.length
      const { next, changed } = expire(batch)
      const part = { id, batch, next, changed, expired: count - batch.rows.length }
      if (offline || !batch.rows.length) {
        // Sweep expired rows and fields even while the destination is unavailable.
        finish(part)
        continue
      }
      parts.push(part)
      size += batch.rows.length
      if (size >= writer.settings.batchSize) {
        offline = await deliver(parts)
        size = 0
        parts = []
      }
    }

    return offline || (!stopped && !blocked && parts.length > 0 && await deliver(parts))
  }

  function flush(): Promise<void> {
    clearTimeout(timer)
    timer = undefined
    if (stopped || blocked || !pending.size) {
      return Promise.resolve()
    }
    if (worker) {
      // An explicit flush also covers requests accepted during the active pass.
      return sequence > through ? worker.then(flush) : worker
    }
    through = sequence
    worker = drain().then(offline => {
      worker = undefined
      schedule(offline ? Math.max(writer.settings.flushIntervalMs, writer.settings.circuitCooldownMs) : undefined)
    }).catch(() => {
      counters.errors_total++
      blocked = true
      worker = undefined
    })

    return worker
  }

  schedule()

  let closing: Promise<void> | undefined

  return {
    accept, flush,
    available: () => !stopped && !blocked,
    stats() {
      const oldest = pending.values().next().value

      return {
        ...counters, bytes: stopped ? 0 : db.bytes(), batches: pending.size,
        oldest_seconds: oldest ? Math.max(0, now() - oldest.added) / 1000 : 0,
        blocked: Number(blocked),
      }
    },
    close() {
      return (closing ??= (async () => {
        stopped = true
        clearTimeout(timer)
        const closingWriter = writer.close()
        if (worker) {
          await worker
        }
        db.close()
        await closingWriter
      })())
    },
  }
}

export type Journal = ReturnType<typeof open>
export type JournalFactory = (writer: BatchWriter, clock: () => Date) => Journal

/** Opt into a single-owner, disk-backed HTTP journal using the runtime's node:sqlite. */
export function sqliteJournal({ directory, ttlMs, maxBytes }: JournalOptions): JournalFactory {
  if (!isAbsolute(directory) || !Number.isSafeInteger(ttlMs) || ttlMs < 1 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 8192) {
    throw new Error('invalid_journal_settings')
  }

  return (writer, clock) => open(writer, clock, { directory, ttlMs, maxBytes })
}
