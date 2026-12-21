import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { privateDatabase } from './private-sqlite.js'

function sync(path: string) {
  const fd = openSync(path, 'r')

  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function digest(id: number, body: string) {
  return createHash('sha256').update(String(id) + '\n').update(body).digest('hex')
}

/** One transaction per HTTP batch. An existing marker forbids implicit database creation. */
export function openSpool(directory: string, name: string, maxBytes: number) {
  directory = resolve(directory)
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (created) {
    for (let folder = directory; folder !== dirname(created) && folder !== dirname(folder); folder = dirname(folder)) {
      sync(dirname(folder))
    }
  }
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('private_storage_required')
  }
  const marker = join(directory, name + '.initialized')
  const file = name + '.sqlite'
  const path = join(directory, file)
  const existing = !!lstatSync(marker, { throwIfNoEntry: false })
  if (existing) {
    if (readFileSync(marker, 'utf8') !== 'floven-1\n' || !lstatSync(path, { throwIfNoEntry: false })?.size) {
      throw new Error('journal_missing_or_truncated')
    }
  } else {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      throw new Error('journal_marker_missing')
    }
    writeFileSync(marker, 'floven-1\n', { flag: 'wx', mode: 0o600 })
    sync(marker)
    sync(directory)
  }

  const db = privateDatabase(directory, file, existing)

  try {
    db.exec('PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=0; PRAGMA journal_size_limit=0')
    if (db.prepare('PRAGMA synchronous').get()?.synchronous !== 3 ||
        db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete' ||
        db.prepare('PRAGMA locking_mode').get()?.locking_mode !== 'exclusive') {
      throw new Error('unsupported_journal_settings')
    }
    const page = Number(db.prepare('PRAGMA page_size').get()?.page_size)
    const pages = Math.floor(maxBytes / page)
    if (pages < 2 || db.prepare('PRAGMA max_page_count=' + pages).get()?.max_page_count !== pages) {
      throw new Error('invalid_journal_size')
    }
    if (!existing) {
      db.exec(`BEGIN EXCLUSIVE;
        PRAGMA application_id=1179407959;
        PRAGMA user_version=1;
        CREATE TABLE spool (id INTEGER PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
        COMMIT;`)
      sync(directory)
    }
    if (db.prepare('PRAGMA application_id').get()?.application_id !== 1179407959 ||
        db.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
        db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
      throw new Error('journal_integrity_error')
    }

    const read = db.prepare('SELECT * FROM spool WHERE id=?')
    const put = db.prepare('INSERT OR REPLACE INTO spool VALUES (?, ?, ?)')
    const remove = db.prepare('DELETE FROM spool WHERE id=?')

    return {
      ids: () => db.prepare('SELECT id FROM spool ORDER BY id').all().map(row => Number(row.id)),
      bytes: () => Number(db.prepare('PRAGMA page_count').get()?.page_count) * page,
      read(id: number) {
        const row = read.get(id)
        if (!row || typeof row.body !== 'string' || row.digest !== digest(id, row.body)) {
          throw new Error('journal_checksum_error')
        }

        return row.body
      },
      save(id: number, body?: string) {
        db.exec('BEGIN IMMEDIATE')

        try {
          if (body === undefined) {
            remove.run(id)
          } else {
            put.run(id, body, digest(id, body))
          }
          db.exec('COMMIT')
        } catch (error) {
          // SQLITE_FULL may already have rolled the transaction back.
          if (db.isTransaction) {
            db.exec('ROLLBACK')
          }
          throw error
        }
      },
      close: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}
