import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** One owner per local file. SQLite releases the exclusive lock on process exit. */
export function privateDatabase(directory: string, name: string, existing = false) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, name)
  const check = (file: string, folder: boolean) => {
    const stat = lstatSync(file)
    if ((folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
      || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error('private_storage_required')
    }
  }
  check(directory, true)
  if (!existing) {
    closeSync(openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600))
  }
  check(path, false)
  const db = new DatabaseSync(path)

  try {
    db.exec(`PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      BEGIN EXCLUSIVE; COMMIT;`)
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
      throw new Error('invalid_database')
    }

    return db
  } catch (error) {
    db.close()
    throw error
  }
}
