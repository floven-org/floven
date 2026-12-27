import { verifyRows, type RowFixture } from './metrics/fixtures.js'
import { validateMetric } from './metrics/validate.js'
import { prepareRow } from './channel.js'
import type { Binding, ChannelDescription, Field } from './model.js'
import { ddl, verifyMigrations } from './schema/index.js'

export type Snapshot = {
  version: 1
  channels: (ChannelDescription & { app: string; metrics?: Binding['metrics'] })[]
}

/** Produces a versioned JSON snapshot of all resolved channel contracts. */
export function describe(bindings: Binding[]): Snapshot {
  return {
    version: 1,
    channels: bindings.map((b) => ({
      app: b.app,
      ...b.channel.describe(),
      ...(b.metrics && { metrics: b.metrics }),
    })),
  }
}

export type Issue = {
  availableSeconds?: number
  requiredSeconds?: number
  code: string
  path: string
  impact: 'server' | 'clients' | 'both' | 'policy' | 'review'
}

function accepts(oldField: Field, next: Field): boolean {
  if (
    oldField.unit !== next.unit ||
    oldField.protection !== next.protection ||
    oldField.kind !== next.kind ||
    (oldField.optional && !next.optional)
  ) {
    return false
  }

  switch (oldField.kind) {
    case 'boolean':
      return true
    case 'int':
      return next.min! <= oldField.min! && next.max! >= oldField.max!
    case 'enum':
      return oldField.values!.every((v) => next.values?.includes(v))
    case 'token':
      return oldField.pattern === next.pattern && next.max! >= oldField.max!
    case 'array':
      return Boolean(
        oldField.item &&
        next.item &&
        accepts(oldField.item, next.item) &&
        (next.maxItems ?? 64) >= (oldField.maxItems ?? 64),
      )
    case 'unknown':
      return true
    default:
      return false
  }
}

function compare(previous: Snapshot, current: Snapshot): Issue[] {
  if (
    previous.version !== 1 ||
    !Array.isArray(previous.channels) ||
    previous.channels.some((c) => typeof c !== 'object' || c === null)
  ) {
    throw new Error('invalid_snapshot')
  }
  const issues: Issue[] = []
  const diff = (a: Snapshot, b: Snapshot, impact: 'server' | 'clients') => {
    for (const old of a.channels) {
      const prefix = old.app + '.' + old.name
      const next = b.channels.find((c) => c.app === old.app && c.name === old.name)
      if (!next) {
        issues.push({ path: prefix, code: 'channel_missing', impact })
        continue
      }
      if ((old.version ?? 1) !== (next.version ?? 1)) {
        if (next.upgrades?.includes(old.version ?? 1)) {
          issues.push({ path: prefix, code: 'upgrade_required', impact: 'review' })
        } else {
          issues.push({ path: prefix, code: 'version_unsupported', impact })
        }
      }
      if (impact === 'server' && JSON.stringify(old.retention) !== JSON.stringify(next.retention)) {
        issues.push({ path: prefix + '.retention', code: 'retention_changed', impact: 'review' })
      }

      if (impact === 'server') {
        const metrics = new Set([...Object.keys(old.metrics ?? {}), ...Object.keys(next.metrics ?? {})])

        for (const name of metrics) {
          if (JSON.stringify(old.metrics?.[name]) !== JSON.stringify(next.metrics?.[name])) {
            issues.push({ path: prefix + '.metrics.' + name, code: 'metric_changed', impact: 'review' })
          }
        }
      }

      if ((old.version ?? 1) !== (next.version ?? 1) && next.upgrades?.includes(old.version ?? 1)) {
        continue
      }

      for (const [event, fields] of Object.entries(old.events)) {
        const path = prefix + '.' + event
        const shape = next.events[event]
        if (!shape) {
          issues.push({ path, code: 'event_missing', impact })
          continue
        }

        for (const [k, field] of Object.entries(fields)) {
          if (
            impact === 'server' &&
            shape[k] &&
            field.maxAgeAtIngestDays !== shape[k]?.maxAgeAtIngestDays
          ) {
            issues.push({ path: path + '.' + k, code: 'field_ingest_age_changed', impact: 'review' })
          }
          if (!shape[k] || !accepts(field, shape[k])) {
            issues.push({
              path: path + '.' + k,
              code: shape[k] ? 'field_incompatible' : 'field_missing',
              impact,
            })
          }
        }

        for (const [k, field] of Object.entries(shape)) {
          if (!fields[k] && !field.optional) {
            issues.push({ path: path + '.' + k, code: 'required_field_added', impact })
          }
        }
      }
    }
  }
  // Check both rollout and rollback. Old processors can reject a new optional field.
  diff(previous, current, 'server')
  diff(current, previous, 'clients')

  return issues
}

/** Synthetic client event fixture used to test backward compatibility. */
export type Fixture = {
  label: string
  app?: string
  channel: string
  input: unknown
  now: string
  expected?: RowFixture['expected']
}

/** Checks schema policies, snapshot compatibility (rollout and rollback), and client fixtures. */
export async function check(
  bindings: Binding[],
  previous?: Snapshot,
  fixtures?: Fixture[],
  sources: Binding[] = bindings,
) {
  const issues: Issue[] = previous ? compare(previous, describe(bindings)) : []

  for (const b of bindings) {
    for (const [name, metric] of Object.entries(b.metrics ?? {})) {
      for (const problem of validateMetric(
        sources.filter((item) => item.app === b.app),
        metric,
      )) {
        issues.push({
          ...problem,
          path: b.app + '.metrics.' + name + '.' + problem.path,
          impact: 'policy',
        })
      }
    }

    try {
      verifyMigrations(
        b.channel.schema.length ? b.channel.schema : [{ id: 'init', sql: ddl(b) }],
        b.policy,
      )
    } catch {
      issues.push({ code: 'schema_policy', path: b.app + '.' + b.channel.name, impact: 'policy' })
    }
  }

  if (fixtures && !Array.isArray(fixtures)) {
    throw new Error('invalid_fixtures')
  }

  const expectedRows = new Map<Binding, { fixture: RowFixture; index: number }[]>()

  for (const [index, f] of (fixtures ?? []).entries()) {
    if (typeof f !== 'object' || f === null) {
      throw new Error('invalid_fixture')
    }
    const b = bindings.find((b) => b.app === (f.app ?? 'default') && b.channel.name === f.channel)
    const now = new Date(f.now)
    if (!Number.isFinite(+now) || !f.label || !/^[\w .-]{1,64}$/.test(f.label)) {
      throw new Error('invalid_fixture')
    }

    try {
      if (!b) {
        throw new Error()
      }
      if (f.expected !== undefined) {
        const rows = expectedRows.get(b) ?? []
        rows.push({ fixture: f as RowFixture, index })
        expectedRows.set(b, rows)
      } else {
        await prepareRow(b, f.input, now)
      }
    } catch {
      issues.push({
        code: 'fixture_rejected',
        path: 'fixtures.' + index + '.' + f.label,
        impact: 'server',
      })
    }
  }

  for (const [binding, rows] of expectedRows) {
    const report = await verifyRows(
      binding,
      rows.map((row) => row.fixture),
    )

    for (const i of report.mismatches) {
      issues.push({ code: 'fixture_row_mismatch', path: 'fixtures.' + rows[i]!.index, impact: 'policy' })
    }
  }

  const oldRejected = issues.some((i) => i.impact === 'server')
  const newRejected = issues.some((i) => i.impact === 'clients')

  let rollout: string = 'compatible'
  if (!previous) {
    rollout = 'unknown'
  } else if (oldRejected && newRejected) {
    rollout = 'expand_contract_first'
  } else if (oldRejected) {
    rollout = 'clients_first'
  } else if (newRejected) {
    rollout = 'server_first'
  }

  let rollback: string = 'compatible'
  if (!previous) {
    rollback = 'unknown'
  } else if (newRejected) {
    rollback = 'old_server_rejects_new_events'
  }

  return {
    version: 1,
    issues,
    fixtures: fixtures?.length || 'unavailable',
    snapshot: previous ? 'checked' : 'unavailable',
    rollout,
    rollback,
    ok: !issues.some((i) => i.impact !== 'review'),
  }
}

/** Validates a sample event locally and returns its mapped table, columns, and TTL metadata. */
export async function inspect(bindings: Binding[], event: string, input: unknown, now: Date) {
  const matches = bindings.filter((b) => Object.hasOwn(b.channel.describe().events, event))
  if (matches.length !== 1) {
    throw new Error('select_unique_app_and_channel')
  }
  if (!Number.isFinite(+now) || !input || typeof input !== 'object') {
    throw new Error('invalid_sample')
  }
  const b = matches[0]!
  const sample =
    'event' in input ? input : { event, id: 'example', occurredAt: now.toISOString(), properties: input }
  if (sample.event !== event) {
    throw new Error('event_mismatch')
  }
  const row = await prepareRow(b, sample, now)

  return {
    version: 1,
    app: b.app,
    channel: b.channel.name,
    event,
    table: b.table,
    retentionClass: b.retentionClass,
    ttlDays: b.channel.retention[b.retentionClass!],
    columns: Object.keys(row),
    properties: Object.keys(row.properties ?? {}),
    fields: b.channel.describe().events[event],
  }
}

export { diff, explain } from './impact.js'
