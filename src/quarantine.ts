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
  const claimKey = (app: string, id: string) => app + '\0' + id
  let closed = false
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
      const payload = input === undefined ? 'null' : JSON.stringify(input)
      const saved = db.prepare(`INSERT INTO entries
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT coalesce(sum(bytes), 0) FROM entries) + ? <= ?`)
        .run(entry.id, entry.app, entry.channel, entry.expiresAt, JSON.stringify(entry), payload, bytes, bytes, maxBytes)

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
      const key = claimKey(app, id)
      if (claims.has(key) || !db.prepare('SELECT 1 FROM entries WHERE app=? AND id=? AND expires>?').get(app, id, clock())) {
        return false
      }
      claims.add(key)

      return true
    },
    release(app, id) {
      claims.delete(claimKey(app, id))
    },
    remove(app, id) {
      claims.delete(claimKey(app, id))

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
    if (closed) {
      return
    }
    closed = true
    clearInterval(timer)
    db.close()
  } }
}
