import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Binding } from '../model.js'
import { applyStep, type Migration, parseSql, sqlName, type TableSchema } from './policy.js'

/** Computes the lowercase hex SHA-256 digest of a string. */
export function checksum(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Computes a deterministic schema fingerprint, or an empty string when no table exists. */
export function fingerprint(schema: TableSchema | undefined): string {
  return schema ? checksum(JSON.stringify(schema)) : ''
}

/** Verified migration step with SQL checksum and before/after schema fingerprints. */
export interface Step extends Migration {
  sourceId?: string
  checksum: string
  before: string
  after: string
  schema: TableSchema
}

/** Validates a migration SQL against `binding.policy` and produces a checksummed `Step`. */
export function stepFrom(
  binding: Binding,
  migration: Migration,
  previous: TableSchema | undefined,
  sourceId?: string,
): Step {
  const schema = applyStep(parseSql(migration.sql, binding.policy, binding), previous)

  return {
    ...migration,
    sourceId,
    schema,
    before: fingerprint(previous),
    after: fingerprint(schema),
    checksum: checksum(migration.sql),
  }
}

type FileStep = Pick<Step, 'id' | 'sourceId' | 'checksum' | 'before' | 'after'>

interface Manifest {
  version: 1
  app: string
  database: string
  tables: Record<string, FileStep[]>
}

function component(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new Error('Invalid app or database for migrations')
  }

  return value
}

// A directory outside the app identifier namespace keeps shared migrations
// stable across reordering, adding an app and switching the selected app.
function historyKey(binding: Binding) {
  return binding.shared ? '-shared' : binding.app
}

/** Resolves the migration directory path for a binding's app scope and database. */
export function projectPath(dir: string, binding: Binding): string {
  return join(dir, component(historyKey(binding)), component(binding.database))
}

function sqlPath(path: string, table: string, entry: FileStep): string {
  return join(path, `${component(table)}-${entry.id}-${entry.checksum}.sql`)
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** Reads the migration manifest for a binding, returning an empty manifest when absent. */
export async function readManifest(path: string, binding: Binding): Promise<Manifest> {
  try {
    const manifest: Manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'))
    if (
      manifest.version !== 1 ||
      manifest.app !== historyKey(binding) ||
      manifest.database !== binding.database ||
      !manifest.tables ||
      typeof manifest.tables !== 'object' ||
      Array.isArray(manifest.tables)
    ) {
      throw new Error('Invalid schema manifest or migration target')
    }

    return manifest
  } catch (error) {
    if (!missing(error)) {
      throw error
    }

    return {
      version: 1,
      app: historyKey(binding),
      database: binding.database,
      tables: Object.create(null),
    }
  }
}

/** Formats the next zero-padded 4-digit migration sequence ID. */
export function nextId(length: number): string {
  return String(length + 1).padStart(4, '0')
}

/** Reads and verifies all SQL migration files recorded in `manifest` for `binding.table`. */
export async function readSteps(
  path: string,
  manifest: Manifest,
  binding: Binding,
): Promise<Step[]> {
  sqlName(binding.table)
  const entries = Object.hasOwn(manifest.tables, binding.table)
    ? manifest.tables[binding.table]
    : []
  if (!Array.isArray(entries)) {
    throw new Error('Invalid schema manifest steps')
  }
  const steps: Step[] = []

  for (const entry of entries) {
    if (
      !entry ||
      entry.id !== nextId(steps.length) ||
      !/^[a-f0-9]{64}$/.test(entry.checksum) ||
      (entry.sourceId !== undefined && !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(entry.sourceId))
    ) {
      throw new Error('Invalid migration metadata')
    }
    const sql = await readFile(sqlPath(path, binding.table, entry), 'utf8')
    const step = stepFrom(binding, { id: entry.id, sql }, steps.at(-1)?.schema, entry.sourceId)
    if (
      step.checksum !== entry.checksum ||
      step.before !== entry.before ||
      step.after !== entry.after
    ) {
      throw new Error(`Invalid checksum or schema fingerprint for migration ${entry.id}`)
    }
    steps.push(step)
  }

  return steps
}

async function writeAtomic(path: string, value: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`

  try {
    await writeFile(temporary, value, { flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Atomically writes new SQL migration files and updates `manifest.json`. */
export async function writeManifest(
  path: string,
  manifest: Manifest,
  changes: { table: string; steps: Step[]; count: number }[],
): Promise<void> {
  for (const { table, steps, count } of changes) {
    const entries = steps.map(({ id, sourceId, checksum, before, after }) => ({
      id,
      sourceId,
      checksum,
      before,
      after,
    }))

    for (const step of steps.slice(-count)) {
      await writeAtomic(sqlPath(path, table, step), step.sql)
    }

    Object.defineProperty(manifest.tables, table, {
      value: entries,
      writable: true,
      configurable: true,
      enumerable: true,
    })
  }

  await writeAtomic(join(path, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
}

/** Acquires an exclusive lock file in `path` for the duration of `work`. */
export async function withFileLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  await mkdir(path, { recursive: true })
  const lockPath = join(path, '.generate.lock')
  const lock = await open(lockPath, 'wx').catch((error) => {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error('Another schema generation owns this project directory')
    }
    throw error
  })

  try {
    return await work()
  } finally {
    try {
      await lock.close()
    } finally {
      await rm(lockPath)
    }
  }
}
