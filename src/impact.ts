import type { Binding } from './model.js'
import type { Fixture, Snapshot } from './check.js'
import { check, describe } from './check.js'
import type { Predicate } from './metrics/filters.js'
import { resolveDefinition } from './metrics/resolve.js'
import { stepsOf, type Metric, type Step } from './metrics/types.js'

function dependencies(definition: Metric, metrics: Readonly<Record<string, Metric>>) {
  const references = new Set<string>()

  function visit(metric: Metric | number) {
    if (typeof metric === 'number') {
      return
    }
    if (metric.kind === 'metricRef' && !references.has(metric.name)) {
      references.add(metric.name)
      if (Object.hasOwn(metrics, metric.name)) {
        visit(metrics[metric.name]!)
      }
    } else if (metric.kind === 'formula') {
      visit(metric.left)
      visit(metric.right)
    } else if (metric.kind === 'conversion') {
      visit(metric.metric)
    }
  }

  visit(definition)

  return [...references]
}

function sourceFields(metric: Metric) {
  const fields = new Map<string, Set<string>>()

  function add(step: Step, key?: string) {
    if (typeof key === 'string') {
      fields.get(step.channel + '.' + step.event)?.add(key)
    }
  }

  function scan(step: Step, predicate?: Predicate) {
    if (predicate && 'key' in predicate) {
      add(step, predicate.key)
    } else if (predicate) {
      predicate.filters.forEach((part) => scan(step, part))
    }
  }

  for (const step of stepsOf(metric)) {
    const path = step.channel + '.' + step.event
    if (!fields.has(path)) {
      fields.set(path, new Set())
    }
    Object.keys(step.filters).forEach((key) => add(step, key))
    scan(step, step.predicate)
  }

  function visit(m: Metric | number) {
    if (typeof m === 'number') {
      return
    }
    if (m.kind === 'formula') {
      visit(m.left)
      visit(m.right)
    } else if (m.kind === 'conversion') {
      visit(m.metric)
    } else if ('steps' in m) {
      for (const step of m.steps) {
        add(step, m.by)
        add(step, m.same)
        add(step, m.orderBy)
      }

      if (m.steps[0]) {
        add(m.steps[0], m.field)
      }
    } else if ('step' in m) {
      add(m.step, m.field)
      if ('other' in m) {
        add(m.step, m.other)
      }
    }
  }

  visit(metric)

  return [...fields].map(([path, keys]) => ({ path, keys: [...keys].sort() }))
}

/** Dependency graph for review. Reports field names without filter values. */
export function explain(bindings: Binding[], name: string) {
  const owners = bindings.filter((b) => b.metrics && Object.hasOwn(b.metrics, name))
  if (owners.length !== 1) {
    throw new Error('select_unique_app_and_metric')
  }
  const owner = owners[0]!
  const bindingsForApp = bindings.filter((b) => b.app === owner.app)
  const metrics = Object.assign(Object.create(null), ...bindingsForApp.map((b) => b.metrics)) as Record<
    string,
    Metric
  >
  const definition = metrics[name]!
  const resolved = resolveDefinition(metrics, definition)

  return {
    app: owner.app,
    name,
    calculation: resolved.kind,
    references: dependencies(definition, metrics),
    deduplication: owner.shared ? ['app_id', 'occurred_at', 'event_id'] : ['occurred_at', 'event_id'],
    sources: sourceFields(resolved).map(({ path, keys }) => {
      const [channel, event] = path.split('.')
      const b = bindingsForApp.find((binding) => binding.channel.name === channel)
      const shape = b?.channel.describe().events[event!]

      return {
        path,
        table: b && b.database + '.' + b.table,
        ttlDays: b?.channel.retention[b.retentionClass!],
        deduplication: b?.shared ? ['app_id', 'occurred_at', 'event_id'] : ['occurred_at', 'event_id'],
        fields: keys.map((key) => ({
          key,
          unit: shape?.[key]?.unit,
          maxAgeAtIngestDays: shape?.[key]?.maxAgeAtIngestDays,
        })),
      }
    }),
  }
}

function snapshotMetrics(snapshot: Snapshot) {
  const apps = new Map<string, Record<string, Metric>>()

  for (const { app, metrics } of snapshot.channels) {
    const group = apps.get(app) ?? (Object.create(null) as Record<string, Metric>)
    Object.assign(group, metrics)
    apps.set(app, group)
  }

  return [...apps].flatMap(([app, metrics]) =>
    Object.entries(metrics).map(([name, definition]) => {
      let sources: ReturnType<typeof sourceFields> = []

      try {
        sources = sourceFields(resolveDefinition(metrics, definition))
      } catch {
        // A historical contract may have unresolved metric references.
      }

      return { app, name, sources, references: dependencies(definition, metrics) }
    }),
  )
}

export async function diff(bindings: Binding[], previous: Snapshot, fixtures: Fixture[] = []) {
  const report = await check(bindings, previous, fixtures)
  const current = describe(bindings)
  const metrics = bindings.flatMap((b) =>
    Object.keys(b.metrics ?? {}).map((name) =>
      explain(
        bindings.filter((i) => i.app === b.app),
        name,
      ),
    ),
  )
  const indexed = [...snapshotMetrics(previous), ...snapshotMetrics(current)]
  const issues = report.issues.map((issue) => {
    const affected = indexed
      .filter((m) => {
        const parts = issue.path.split('.')
        const changed = issue.code === 'metric_changed' ? parts.at(-1) : undefined
        if (issue.impact === 'policy' && parts[1] === 'metrics') {
          return parts[0] === m.app && (m.name === parts[2] || m.references.includes(parts[2]!))
        }
        if (changed) {
          return (
            issue.path.startsWith(m.app + '.') && (m.name === changed || m.references.includes(changed))
          )
        }

        return m.sources.some(({ path, keys }) => {
          const source = m.app + '.' + path

          return (
            source === issue.path ||
            source.startsWith(issue.path + '.') ||
            issue.path === source.split('.').slice(0, 2).join('.') + '.retention' ||
            keys.some((key) => source + '.' + key === issue.path)
          )
        })
      })
      .map((m) => m.app + '.' + m.name)

    return { ...issue, affected: [...new Set(affected)].sort() }
  })
  const clients = fixtures.map(({ label }, index) => ({
    label,
    accepted: !report.issues.some(
      ({ code, path }) =>
        code.startsWith('fixture_') &&
        (path === 'fixtures.' + index || path.startsWith('fixtures.' + index + '.')),
    ),
  }))

  return { ...report, issues, clients, channels: current.channels.length, metrics }
}
