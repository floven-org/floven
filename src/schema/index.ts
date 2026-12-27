import type { Binding, Store } from '../model.js'
import {
  assertEventTable,
  type Change,
  type Deployed,
  executeChanges,
  inspectDeployed,
  lockDatabase,
  matchesStep,
} from './deployed.js'
import {
  checksum,
  fingerprint,
  nextId,
  projectPath,
  readManifest,
  readSteps,
  type Step,
  stepFrom,
  withFileLock,
  writeManifest,
} from './files.js'
import {
  alterTtl,
  ddl,
  declaredRetention,
  sqlName,
  type TableSchema,
  verifyMigrations,
} from './policy.js'

export type { Migration, SchemaPolicy } from './policy.js'

export { ddl, defaultPrivacySchemaPolicy, isSupportedColumnType, verifyMigrations } from './policy.js'

type Command = 'push' | 'generate' | 'migrate' | 'verify' | 'plan' | 'live-verify' | 'apply'

interface Options {
  store: (binding: Binding) => Store
  dir: string
  env: Record<string, string | undefined>
  allowTtlShortening?: boolean
  baseline?: boolean
}

function canonicalClickHouse(binding: Binding): string {
  let url: URL

  try {
    url = new URL(binding.clickhouse)
  } catch {
    throw new Error('Invalid ClickHouse URL')
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Invalid ClickHouse protocol')
  }

  return url.origin
}

function allowWrites(binding: Binding, options: Options): void {
  const host = new URL(canonicalClickHouse(binding)).hostname
  if (binding.target === 'local') {
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(host)) {
      throw new Error('Local schema writes require a loopback ClickHouse endpoint')
    }

    return
  }
  if (
    binding.target !== 'live' ||
    options.env.ALLOW_CLICKHOUSE_SCHEMA_APPLY !== '1' ||
    !options.env.CLICKHOUSE_DDL_EXECUTOR?.trim()
  ) {
    throw new Error(
      'Schema writes require ALLOW_CLICKHOUSE_SCHEMA_APPLY=1 and CLICKHOUSE_DDL_EXECUTOR',
    )
  }
}

function desiredSteps(binding: Binding): Step[] {
  const migrations = binding.channel.schema ?? []
  if (!migrations.length) {
    return [stepFrom(binding, { id: nextId(0), sql: ddl(binding) }, undefined)]
  }
  verifyMigrations(migrations, binding.policy)
  const steps: Step[] = []

  for (const migration of migrations) {
    steps.push(
      stepFrom(
        binding,
        { id: nextId(steps.length), sql: migration.sql },
        steps.at(-1)?.schema,
        migration.id,
      ),
    )
  }

  if (
    JSON.stringify(steps.at(-1)?.schema.retention) !== JSON.stringify(declaredRetention(binding))
  ) {
    throw new Error('Custom migrations must cover the declared TTL and retention classes')
  }

  return steps
}

function assertCompatible(current: TableSchema | undefined, desired: TableSchema): void {
  if (!current) {
    return
  }
  if (
    current.shared !== desired.shared ||
    JSON.stringify(current.columns) !== JSON.stringify(desired.columns)
  ) {
    throw new Error('Schema drift or unsupported change to ClickHouse columns')
  }
  const expected = new Set(desired.retention.map(([name]) => name))
  if (current.retention.some(([name]) => !expected.has(name))) {
    throw new Error('Cannot remove a retention class while stored events may still use it')
  }
}

function wouldShorten(current: TableSchema | undefined, desired: TableSchema): boolean {
  const before = new Map(current?.retention)

  return desired.retention.some(([name, days]) => days < (before.get(name) ?? days))
}

function requireTtlReview(
  current: TableSchema | undefined,
  desired: TableSchema,
  options: Options,
): void {
  assertCompatible(current, desired)
  if (wouldShorten(current, desired) && !options.allowTtlShortening) {
    throw new Error('TTL shortening needs explicit approval')
  }
}

function generatedSteps(
  binding: Binding,
  stored: Step[],
  desired: Step[],
  options: Options,
): Step[] {
  const current = stored.at(-1)?.schema
  const final = desired.at(-1)!.schema
  if (binding.channel.schema?.length) {
    const exactPrefix = stored.every(
      (step, index) =>
        step.sourceId === desired[index]?.sourceId && step.checksum === desired[index]?.checksum,
    )
    if (!exactPrefix) {
      throw new Error('Custom migration history differs from reviewed files')
    }

    for (let index = stored.length; index < desired.length; index++) {
      const next = desired[index]!
      requireTtlReview(desired[index - 1]?.schema, next.schema, options)
    }

    return desired
  }
  if (!current) {
    return desired
  }
  if (fingerprint(current) === fingerprint(final)) {
    return stored
  }
  requireTtlReview(current, final, options)

  return [
    ...stored,
    stepFrom(
      binding,
      { id: nextId(stored.length), sql: alterTtl(binding, final.retention) },
      current,
    ),
  ]
}

function pendingPush(state: Deployed, desired: Step[]): Change | undefined {
  const pending = state.pending
  if (!pending) {
    return undefined
  }
  if (pending.kind !== 'push') {
    throw new Error('Resume the pending reviewed migration before pushing')
  }
  const final = desired.at(-1)!
  const reached = fingerprint(state.schema) === pending.after
  const candidates = [...desired]
  if (state.schema) {
    const sql = alterTtl(state.binding, final.schema.retention)
    const step = stepFrom(state.binding, { id: pending.id, sql }, state.schema)
    candidates.push({ ...step, before: pending.before })
  }
  const match = candidates
    .map((step) => ({ ...step, id: pending.id }))
    .find((step) => matchesStep(pending, step))
  if (!match) {
    throw new Error('Pending push differs from the configured schema')
  }

  return { step: match, action: reached ? 'confirm' : 'apply' }
}

function pushChanges(state: Deployed, desired: Step[], options: Options): Change[] {
  const pending = pendingPush(state, desired)
  const current = pending?.step.schema ?? state.schema
  const final = desired.at(-1)!.schema
  const changes: Change[] = pending ? [pending] : []
  if (pending?.action === 'apply') {
    requireTtlReview(state.schema, pending.step.schema, options)
  }
  if (fingerprint(current) === fingerprint(final)) {
    return changes
  }
  if (state.history.some((entry) => entry.kind !== 'push')) {
    throw new Error('This table uses reviewed schema migrations')
  }
  if (current) {
    requireTtlReview(current, final, options)
    const id = 'push-' + nextId(state.history.length + changes.length)
    const step = stepFrom(
      state.binding,
      { id, sql: alterTtl(state.binding, final.retention) },
      current,
    )

    return [...changes, { step, action: 'apply' }]
  }

  for (const step of desired) {
    const previous = changes.at(-1)?.step.schema
    requireTtlReview(previous, step.schema, options)
    changes.push({
      step: { ...step, id: 'push-' + nextId(state.history.length + changes.length) },
      action: 'apply',
    })
  }

  return changes
}

function baselineStep(steps: Step[], index: number): Step {
  const step = steps[index]!

  return {
    ...step,
    sql: '',
    before: step.after,
    checksum: checksum(JSON.stringify(steps.slice(0, index + 1).map((step) => step.checksum))),
  }
}

function fileChanges(state: Deployed, steps: Step[], options: Options): Change[] {
  if (state.pending && state.pending.kind !== 'file') {
    throw new Error('Resume the pending push before applying reviewed migrations')
  }
  const baseline = state.history.find((entry) => entry.kind === 'baseline')
  const confirmed = state.history.filter((entry) => entry.kind === 'file')
  let offset = 0
  const changes: Change[] = []
  if (baseline) {
    const index = steps.findIndex((step) => step.id === baseline.id)
    if (index < 0 || !matchesStep(baseline, baselineStep(steps, index))) {
      throw new Error('Reviewed baseline history was altered')
    }
    offset = index + 1
  }

  for (const entry of confirmed) {
    if (!steps[offset] || !matchesStep(entry, steps[offset]!)) {
      throw new Error('Applied migration history was altered')
    }
    offset++
  }

  if (!offset && !state.pending && state.schema) {
    if (!options.baseline) {
      throw new Error('Existing schema requires explicit baseline approval')
    }
    const matching = steps
      .map((step, index) => (step.after === fingerprint(state.schema) ? index : -1))
      .filter((index) => index >= 0)
    if (matching.length !== 1) {
      throw new Error('Existing schema has no unambiguous reviewed baseline')
    }
    offset = matching[0]! + 1
    changes.push({ step: baselineStep(steps, offset - 1), action: 'baseline' })
  }
  if (state.pending && !steps[offset]) {
    throw new Error('Pending reviewed migration file is missing')
  }
  let previous = state.schema

  for (const step of steps.slice(offset)) {
    const pending = step === steps[offset] ? state.pending : undefined
    if (pending && !matchesStep(pending, step)) {
      throw new Error('Pending migration history was altered')
    }
    const value = fingerprint(previous)
    if (pending && value === step.after) {
      changes.push({ step, action: 'confirm' })
    } else {
      if (value !== step.before) {
        throw new Error('Deployed schema does not match the next migration')
      }
      requireTtlReview(previous, step.schema, options)
      changes.push({ step, action: 'apply' })
    }
    previous = step.schema
  }

  return changes
}

/** Executes a schema CLI command (`push`, `generate`, `migrate`, `verify`, `plan`, `live-verify`, or `apply`). */
export async function runSchema(command: Command, bindings: Binding[], options: Options) {
  const writes = command === 'push' || command === 'migrate' || command === 'apply'
  const desired = new Map(
    bindings.map((binding) => {
      sqlName(binding.database)
      assertEventTable(binding)
      if (writes) {
        allowWrites(binding, options)
      }

      return [binding, desiredSteps(binding)]
    }),
  )
  const targets = bindings.map(({ app, database, table, channel, target }) => ({
    app,
    database,
    table,
    channel: channel.name,
    target,
  }))
  const report = (
    changes: {
      app: string
      table: string
      id: string
      checksum: string
      action: string
      sql: string
    }[],
  ) => ({ version: 1, command, changed: changes.length, changes, targets })
  const describe = (binding: Binding, step: Step, action: string) => ({
    app: binding.app,
    table: binding.table,
    id: step.id,
    checksum: step.checksum,
    action,
    sql: step.sql,
  })

  if (command === 'generate' || command === 'verify') {
    const groups = new Map<string, Binding[]>()

    for (const binding of bindings) {
      const path = projectPath(options.dir, binding)
      const group = groups.get(path)
      if (group) {
        group.push(binding)
      } else {
        groups.set(path, [binding])
      }
    }

    const entries = [...groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, group]) => ({
        path,
        group: [...new Map(group.map((binding) => [binding.table, binding])).values()],
      }))
    const stage = async () =>
      Promise.all(
        entries.map(async ({ path, group }) => {
          const manifest = await readManifest(path, group[0]!)
          const pending = await Promise.all(
            group.map(async (binding) => {
              const stored = await readSteps(path, manifest, binding)
              const steps =
                command === 'generate'
                  ? generatedSteps(binding, stored, desired.get(binding)!, options)
                  : stored

              return { table: binding.table, binding, steps, count: steps.length - stored.length }
            }),
          )

          return { path, manifest, pending: pending.filter((entry) => entry.count > 0) }
        }),
      )
    const checked = await stage()
    if (command === 'verify' || checked.every((entry) => !entry.pending.length)) {
      return report([])
    }
    const lock = async (index: number): Promise<ReturnType<typeof report>> => {
      const entry = entries[index]
      if (entry) {
        return withFileLock(entry.path, () => lock(index + 1))
      }
      const planned = await stage()

      for (const { path, manifest, pending } of planned) {
        if (pending.length) {
          await writeManifest(path, manifest, pending)
        }
      }

      return report(
        planned.flatMap(({ pending }) =>
          pending.flatMap(({ binding, steps, count }) =>
            steps.slice(-count).map((step) => describe(binding, step, 'generate')),
          ),
        ),
      )
    }

    return lock(0)
  }

  const files = new Map<Binding, Step[]>()
  if (command === 'migrate' || command === 'apply' || command === 'plan') {
    for (const binding of bindings) {
      const path = projectPath(options.dir, binding)
      const steps = await readSteps(path, await readManifest(path, binding), binding)
      if (!steps.length && command !== 'plan') {
        throw new Error(`No reviewed migrations for ${binding.app}/${binding.channel.name}`)
      }
      if (steps.length) {
        files.set(binding, steps)
      }
    }
  }
  const distinct = [
    ...new Map(
      bindings.map((binding) => [
        `${canonicalClickHouse(binding)}/${binding.database}/${binding.table}`,
        binding,
      ]),
    ).values(),
  ]
  const stores = new Map(distinct.map((binding) => [binding, options.store(binding)]))
  const plan = async () =>
    Promise.all(
      distinct.map(async (binding) => {
        const state = await inspectDeployed(binding, stores.get(binding)!)
        const final = desired.get(binding)!.at(-1)!
        if (command === 'live-verify') {
          if (state.pending || fingerprint(state.schema) !== final.after) {
            throw new Error(`Schema drift in ${binding.database}.${binding.table}`)
          }

          return { state, changes: [], kind: 'push' as const }
        }
        const reviewed = files.get(binding)
        if (reviewed && command !== 'push') {
          // Each approved file can be deployed independently of newer contract changes.
          assertCompatible(reviewed.at(-1)?.schema, final.schema)

          return { state, changes: fileChanges(state, reviewed, options), kind: 'file' as const }
        }

        return {
          state,
          changes: pushChanges(state, desired.get(binding)!, options),
          kind: 'push' as const,
        }
      }),
    )
  const preview = await plan()
  const format = (plans: typeof preview) =>
    report(
      plans.flatMap(({ state, changes }) =>
        changes.map(({ step, action }) => describe(state.binding, step, action)),
      ),
    )
  if (!writes || preview.every(({ changes }) => !changes.length)) {
    return format(preview)
  }

  const lockedTargets = new Map(
    preview.map(({ state }) => [
      `${canonicalClickHouse(state.binding)}/${state.binding.database}`,
      state,
    ]),
  )
  const release: (() => Promise<void>)[] = []
  let failed = false

  try {
    for (const [, state] of [...lockedTargets].sort(([a], [b]) => a.localeCompare(b))) {
      release.push(await lockDatabase(state))
    }

    const checked = await plan()

    for (const { state, changes, kind } of checked) {
      await executeChanges(state, kind, changes)
    }

    return format(checked)
  } catch (error) {
    failed = true
    throw error
  } finally {
    const releases = await Promise.allSettled(release.reverse().map((unlock) => unlock()))
    if (!failed && releases.some((result) => result.status === 'rejected')) {
      throw new Error('Unable to release the ClickHouse schema lock')
    }
  }
}
