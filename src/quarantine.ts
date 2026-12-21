import { privateDatabase } from './private-sqlite.js'
import type { QuarantineEntry, QuarantineRecord, QuarantineStore } from './http/replay.js'

export type { QuarantineEntry, QuarantineRecord, QuarantineStore, QuarantineOptions, ReplaySelection } from './http/replay.js'

/** Open an owner-only SQLite directory on a local POSIX filesystem. Always close it after the last receiver. */
export function openQuarantine(directory: string, options: { now?: () => Date; sweepMs?: number } = {}) {
  const sweepMs = options.sweepMs ?? 60000
  if (!Number.isSafeInteger(sweepMs) || sweepMs < 1 || sweepMs > 2147483647) {
    throw new Error('invalid_sweep_interval')
  }
  const clock = () => options.now?.().getTime() ?? Date.now()
  const db = privateDatabase(directory, 'quarantine.sqlite')
  const claims = new Set<string>()
  const sweep = () => Number(db.prepare('DELETE FROM entries WHERE expires <= ?').run(clock()).changes)

  try {
    db.exec(`CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY, app TEXT NOT NULL, channel TEXT NOT NULL, expires INTEGER NOT NULL,
      metadata TEXT NOT NULL, payload TEXT NOT NULL, bytes INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS expiry ON entries(expires)`)
    sweep()
  } catch (error) {
    db.close()
    throw error
  }

  let sweepErrors = 0
  const timer = setInterval(() => {
    try {
      sweep()
    } catch {
      sweepErrors++
    }
  }, sweepMs)
  timer.unref()
  const store: QuarantineStore = {
    save(record, maxBytes) {
      sweep()
      const { input, ...entry } = record
      const bytes = Buffer.byteLength(JSON.stringify(record))
      if (entry.expiresAt <= clock() || !Number.isSafeInteger(maxBytes) || bytes > maxBytes) {
        return 'limited'
      }
      const saved = db.prepare(`INSERT INTO entries
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT coalesce(sum(bytes), 0) FROM entries) + ? <= ?`)
        .run(entry.id, entry.app, entry.channel, entry.expiresAt, JSON.stringify(entry), JSON.stringify(input), bytes, bytes, maxBytes)

      return saved.changes ? 'saved' : 'limited'
    },
    list(app, channel) {
      return db.prepare('SELECT metadata FROM entries WHERE app=? AND channel=? AND expires>? ORDER BY rowid')
        .all(app, channel, clock()).map(row => JSON.parse(String(row.metadata)) as QuarantineEntry)
    },
    read(app, id) {
      const row = db.prepare('SELECT metadata, payload FROM entries WHERE app=? AND id=? AND expires>?').get(app, id, clock())
      if (!row) {
        return undefined
      }

      return { ...JSON.parse(String(row.metadata)), input: JSON.parse(String(row.payload)) } as QuarantineRecord
    },
    claim(app, id) {
      if (claims.has(id) || !db.prepare('SELECT 1 FROM entries WHERE app=? AND id=? AND expires>?').get(app, id, clock())) {
        return false
      }
      claims.add(id)

      return true
    },
    release(_app, id) {
      claims.delete(id)
    },
    remove(app, id) {
      return !!db.prepare('DELETE FROM entries WHERE app=? AND id=?').run(app, id).changes
    },
    clear(app, channel) {
      if (channel === undefined) {
        return Number(db.prepare('DELETE FROM entries WHERE app=?').run(app).changes)
      }

      return Number(db.prepare('DELETE FROM entries WHERE app=? AND channel=?').run(app, channel).changes)
    },
  }

  return { ...store, sweep, get sweepErrors() {
    return sweepErrors
  }, close() {
    clearInterval(timer)
    db.close()
  } }
}
