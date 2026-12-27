import { identifier, matchesField } from '../channel.js'
import type { Binding } from '../model.js'
import type { Predicate } from './filters.js'
import { bindingList, metricBindings, resolveMetric, type Bindings } from './resolve.js'
import { conversionFactor, formulaUnit, unitOf } from './units.js'
import type { Metric, Step } from './types.js'
import { stepsOf } from './types.js'

export interface MetricProblem {
  code: string
  path: string
  availableSeconds?: number
  requiredSeconds?: number
}

/** Checks the selected channel and retention class, including every branch of formulas. */
export function inspectMetric(
  bindings: Bindings,
  definition: Metric,
  group: readonly string[] = [],
) {
  const name = bindingList(bindings)[0]?.channel.name ?? ''
  const issues: MetricProblem[] = []
  const problem = (code: string, path = name) => issues.push({ code, path })
  let metric: Metric
  let history: number
  let sources: readonly Binding[]

  try {
    metric = resolveMetric(bindings, definition)
    sources = metricBindings(bindings, stepsOf(metric).map((step) => step.channel))
    history = Math.min(...sources.map(historySeconds))
  } catch (error) {
    problem((error as Error).message)

    return { issues, history: 0 }
  }

  const descriptions = new Map(sources.map((b) => [b.channel.name, b.channel.describe().events]))
  const field = (step: Step, key: string, numeric = false, required = false, known = false) => {
    const events = descriptions.get(step.channel)
    const shape = events && Object.hasOwn(events, step.event) ? events[step.event]! : {}
    const path = step.event + '.' + key
    if (typeof key !== 'string' || !Object.hasOwn(shape, key)) {
      problem('metric_missing_field', path)

      return
    }
    const f = shape[key]!
    if (f.maxAgeAtIngestDays !== undefined) {
      history = Math.min(history, f.maxAgeAtIngestDays * 86400)
    }
    if (((required || known) && f.protection === 'mask') || (numeric && f.protection)) {
      problem('metric_protected_field', path)
    }
    if (numeric && f.kind !== 'int') {
      problem('metric_non_numeric', path)
    }
    if ((required && f.optional) || ((required || known) && f.kind === 'unknown')) {
      problem('metric_unreliable_key', path)
    }

    return f
  }
  const dimensions = new Map<string, string>()
  const dimension = (step: Step, key: string, required = true) => {
    const f = field(step, key, false, required, true)
    if (!f) {
      return
    }
    const type = f.kind + (f.unit ? ':' + f.unit : '')
    if (dimensions.has(key) && dimensions.get(key) !== type) {
      problem('metric_key_type_mismatch', step.event + '.' + key)
    }
    dimensions.set(key, type)
  }

  function filter(step: Step, expression: Predicate) {
    const invalid = (key: string) => problem('metric_invalid_filter', step.event + '.' + key)
    if (!expression || typeof expression !== 'object') {
      invalid('where')

      return
    }
    if (!('key' in expression)) {
      if (!['and', 'or'].includes(expression.op) || !Array.isArray(expression.filters) ||
        expression.filters.length < 2) {
        invalid('where')

        return
      }

      for (const child of expression.filters) {
        filter(step, child)
      }

      return
    }

    const { key } = expression
    const f = field(step, key)
    if (!f) {
      return
    }
    if (f.protection) {
      problem('metric_protected_field', step.event + '.' + key)

      return
    }
    if (expression.op === 'in') {
      if (!Array.isArray(expression.values) || expression.values.length === 0 ||
        !expression.values.every((value) => matchesField(f, value))) {
        invalid(key)
      }

      return
    }
    if (f.kind !== 'int') {
      invalid(key)

      return
    }
    if (expression.op === 'between') {
      if (!Number.isSafeInteger(expression.lower) || !Number.isSafeInteger(expression.upper) ||
        expression.lower > expression.upper) {
        invalid(key)
      }

      return
    }
    if (!['gt', 'gte', 'lt', 'lte'].includes(expression.op) || !Number.isSafeInteger(expression.value)) {
      invalid(key)
    }
  }

  for (const step of stepsOf(metric)) {
    const events = descriptions.get(step.channel)
    if (!events || !Object.hasOwn(events, step.event)) {
      problem('metric_unknown_event', step.channel + '.' + step.event)
      continue
    }

    for (const [key, value] of Object.entries(step.filters)) {
      const f = field(step, key)
      if (f?.protection) {
        problem('metric_protected_field', step.event + '.' + key)
      } else if (f && !matchesField(f, value)) {
        problem('metric_invalid_filter', step.event + '.' + key)
      }
    }

    if (step.predicate !== undefined) {
      filter(step, step.predicate)
    }

    for (const key of group) {
      dimension(step, key, false)
    }
  }

  function visit(m: Metric | number): string | undefined {
    if (typeof m === 'number') {
      if (!Number.isFinite(m)) {
        problem('metric_invalid_constant')
      }

      return
    }
    if (m.kind === 'formula') {
      const left = visit(m.left)
      const right = visit(m.right)

      return formulaUnit(m, left, right, problem)
    }
    if (m.kind === 'conversion') {
      const unit = visit(m.metric)
      if (unit !== m.from || conversionFactor(m) === undefined) {
        problem('metric_invalid_conversion')
      }

      return m.to
    }
    if (m.kind === 'metricRef') {
      problem('metric_unresolved_reference')

      return
    }
    if ('limit' in m && (!Number.isInteger(m.limit) || m.limit < 1 || m.limit > 10000)) {
      problem('metric_invalid_limit')
    }
    if ('steps' in m) {
      const n = m.steps.length
      const multiple = ['sequence', 'funnel', 'timeBetween', 'retention', 'attribution'].includes(m.kind)
      const exactOne = ['stickiness', 'frequency', 'cohort', 'lifecycle'].includes(m.kind)
      const exactTwo = ['timeBetween', 'retention', 'attribution'].includes(m.kind)
      if (
        n < (multiple ? 2 : 1) ||
        n > 32 ||
        (exactOne && n !== 1) ||
        (exactTwo && n !== 2)
      ) {
        problem('metric_invalid_steps')
      }
      if (
        !Number.isSafeInteger(m.seconds) ||
        m.seconds < 0 ||
        m.seconds > 2147483647 ||
        ((multiple || m.kind === 'lifecycle') && !m.seconds)
      ) {
        problem('metric_invalid_window')
      }

      if (m.orderBy !== undefined && m.kind !== 'funnel' && m.kind !== 'sequence') {
        problem('metric_invalid_order')
      }

      for (const step of m.steps) {
        dimension(step, m.by)
        if (m.orderBy !== undefined) {
          field(step, m.orderBy, true, true)
        }
        if (m.same !== undefined) {
          dimension(step, m.same)
        }
      }

      if (m.kind === 'attribution' && m.steps[0]) {
        field(m.steps[0], m.field!, false, true)
        if (!['first', 'last', 'linear'].includes(m.model)) {
          problem('metric_invalid_attribution')
        }
      }
      const available = history
      const required = m.seconds * (m.kind === 'lifecycle' ? 2 : 1)
      if (required >= available) {
        issues.push({
          code: 'metric_insufficient_history',
          path: name,
          availableSeconds: available,
          requiredSeconds: required,
        })
      }

      return
    }
    if (m.kind !== 'count') {
      field(m.step, m.field!, !['distinct', 'distribution', 'top'].includes(m.kind))
    }
    if (m.kind === 'correlation') {
      field(m.step, m.other!, true)
    }
    if (
      m.kind === 'percentile' &&
      (!Number.isFinite(m.quantile) || m.quantile! < 0 || m.quantile! > 1)
    ) {
      problem('metric_invalid_quantile')
    }
    if (m.kind === 'histogram' && (!Number.isSafeInteger(m.width) || m.width! <= 0)) {
      problem('metric_invalid_width')
    }

    return unitOf(sources, m)
  }

  visit(metric)

  return { issues, history }
}

export function validateMetric(bindings: Bindings, definition: Metric, group: readonly string[] = []): MetricProblem[] {
  return inspectMetric(bindings, definition, group).issues
}

export function historySeconds(binding: Binding) {
  const days = binding.channel.retention[identifier(binding.retentionClass!)]
  if (!days) {
    throw new Error('invalid_retention_class')
  }

  return days * 86400
}
