import type { Binding } from '../model.js'
import type { Metric, Scalar } from './types.js'

export type Bindings = Binding | readonly Binding[]

export function bindingList(input: Bindings): readonly Binding[] {
  return 'channel' in input ? [input] : input
}

function scalarDefinition(metric: Metric): Scalar {
  if ('limit' in metric) {
    throw new Error('metric_reference_not_scalar')
  }

  return metric
}

export function resolveDefinition(
  metrics: Readonly<Record<string, Metric>>,
  definition: Metric | string,
): Metric {
  const resolved = new Map<string, Metric>()
  const active = new Set<string>()

  function named(name: string): Metric {
    if (active.has(name)) {
      throw new Error('metric_reference_cycle')
    }
    if (!Object.hasOwn(metrics, name)) {
      throw new Error('metric_unknown_name')
    }
    const known = resolved.get(name)
    if (known) {
      return known
    }

    active.add(name)
    const result = visit(metrics[name]!)
    active.delete(name)
    resolved.set(name, result)

    return result
  }

  function operand(value: Scalar | number): Scalar | number {
    return typeof value === 'number' ? value : scalarDefinition(visit(value))
  }

  function visit(metric: Metric): Metric {
    if (metric.kind === 'metricRef') {
      return scalarDefinition(named(metric.name))
    }
    if (metric.kind === 'formula') {
      return { ...metric, left: operand(metric.left), right: operand(metric.right) }
    }
    if (metric.kind === 'conversion') {
      return { ...metric, metric: scalarDefinition(visit(metric.metric)) }
    }

    return metric
  }

  return typeof definition === 'string' ? named(definition) : visit(definition)
}

export function resolveMetric(bindings: Bindings, metric: Metric | string): Metric {
  const metrics = Object.assign(Object.create(null) as Record<string, Metric>, ...bindingList(bindings).map((b) => b.metrics))

  return resolveDefinition(metrics, metric)
}

/** Use only the sources referenced by the resolved definition. */
export function metricBindings(bindings: Bindings, channels: readonly string[]): readonly Binding[] {
  const list = bindingList(bindings)
  const first = list[0]
  if (!first || list.some((b) => b.app !== first.app || b.clickhouse !== first.clickhouse)) {
    throw new Error('metric_incompatible_sources')
  }
  const sources = list.filter((b) => channels.includes(b.channel.name))
  if (new Set(sources.map((b) => b.channel.name)).size !== sources.length) {
    throw new Error('metric_ambiguous_channel')
  }
  if (new Set(sources.map((b) => JSON.stringify([b.database, b.table]))).size !== sources.length) {
    throw new Error('metric_ambiguous_table')
  }

  return channels.length ? sources : [first]
}
