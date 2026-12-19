import type { Binding } from '../model.js'
import type { Conversion, Formula } from './types.js'

const timeScale = { ms: 1, s: 1000, min: 60000, h: 3600000 }

export const validUnit = (unit: string) =>
  Object.hasOwn(timeScale, unit) || unit === 'bytes' || unit === 'percent' || /^[A-Z]{3}$/.test(unit)

export function conversionFactor(metric: Conversion): number | undefined {
  const { from, to, factor } = metric
  if (!validUnit(from) || !validUnit(to)) {
    return
  }
  const scales: Partial<Record<string, number>> = timeScale
  const source = Object.hasOwn(scales, from) ? scales[from] : undefined
  const target = Object.hasOwn(scales, to) ? scales[to] : undefined
  if (source && target) {
    const scale = source / target

    return factor === undefined || factor === scale ? scale : undefined
  }
  if (from === to) {
    return factor === undefined || factor === 1 ? 1 : undefined
  }

  return /^[A-Z]{3}$/.test(from) && /^[A-Z]{3}$/.test(to) &&
    factor !== undefined && Number.isFinite(factor) && factor > 0
    ? factor
    : undefined
}

export function formulaUnit(
  metric: Formula,
  left: string | undefined,
  right: string | undefined,
  problem: (code: string) => void,
): string | undefined {
  switch (metric.operator) {
    case '+':
    case '-':
      if (left !== right) {
        problem('metric_unit_mismatch')
      }

      return left
    case '*':
      if (left && right) {
        problem('metric_unit_mismatch')
      }

      return left ?? right
    case '/':
      if (right && left !== right) {
        problem('metric_unit_mismatch')
      }

      return right ? undefined : left
    default:
      problem('metric_invalid_operator')
  }
}

export function unitOf(bindings: readonly Binding[], metric: import('./types.js').Metric): string | undefined {
  if (metric.kind === 'formula') {
    const left = typeof metric.left === 'number' ? undefined : unitOf(bindings, metric.left)
    const right = typeof metric.right === 'number' ? undefined : unitOf(bindings, metric.right)

    return formulaUnit(metric, left, right, () => {})
  }
  if (metric.kind === 'conversion') {
    return metric.to
  }
  if (metric.kind === 'timeBetween') {
    return 'ms'
  }
  if ('steps' in metric || metric.kind === 'metricRef' || !metric.field ||
    ['count', 'distinct', 'correlation'].includes(metric.kind)) {
    return
  }
  const events = bindings.find((b) => b.channel.name === metric.step.channel)?.channel.describe().events

  return events?.[metric.step.event]?.[metric.field]?.unit
}
