import { verifyRows, type RowFixture } from './fixtures.js'
import type { Store } from '../model.js'
import { metricBindings, resolveMetric, type Bindings } from './resolve.js'
import { calendarIntervals, compile, type CalendarInterval, type Selection } from './sql.js'
import { seconds, stepsOf, type Duration, type Metric } from './types.js'
import { unitOf } from './units.js'

export * from './builders.js'
export { and, between, gt, gte, in, lt, lte, oneOf, or, type Predicate } from './filters.js'
export { resolveDefinition, resolveMetric } from './resolve.js'
export {
  events,
  type Aggregate,
  type Breakdown,
  type Conversion,
  type Duration,
  type EventRef,
  type Formula,
  type Journey,
  type Metric,
  type MetricRef,
  type Scalar,
  type Step,
} from './types.js'
export { validateMetric, type MetricProblem } from './validate.js'
export type { CalendarInterval } from './sql.js'

export type ValueFor<K extends Metric['kind']> =
  K extends 'distribution' | 'top' ? [string, number][] :
    K extends 'histogram' ? [number, number][] :
    K extends 'funnel' | 'lifecycle' ? number[] :
    K extends 'paths' ? [string[], number][] :
    K extends 'cohort' | 'attribution' ? [string, number][] :
  number | null

export interface Result<V = ValueFor<Metric['kind']>> {
  segment: string[]
  bucket: string
  period: 'current' | 'previous'
  value: V
}

const intervals = { minute: 60, hour: 3600, day: 86400, week: 604800 }

export type Interval = CalendarInterval

/** Every modifier returns a new query, leaving reusable base queries intact. */
export interface Query<V = ValueFor<Metric['kind']>> {
  groupBy(...fields: string[]): Query<V>
  last(range: Duration): Query<V>
  interval(unit: Interval): Query<V>
  calendarInterval(unit: CalendarInterval): Query<V>
  timezone(zone: string): Query<V>
  compare(period: 'previous'): Query<V>
  rolling(window: Duration): Query<V>
  cumulative(): Query<V>
  readonly unit: string | undefined
  toSQL(): string
  run(store: Pick<Store, 'query'>): Promise<Result<V>[]>
  replay(store: Pick<Store, 'query'>, fixtures: readonly RowFixture[]): Promise<Result<V>[]>
}

async function read<V>(store: Pick<Store, 'query'>, sql: string): Promise<Result<V>[]> {
  const response = (await store.query(sql)).trim()

  return response ? response.split('\n').map((line) => JSON.parse(line) as Result<V>) : []
}

function query<V>(
  bindings: Bindings,
  metric: Metric,
  clock: () => Date,
  selection: Selection,
  interval?: Interval,
  calendar = false,
): Query<V> {
  const next = (change: Partial<Selection>, unit = interval, aligned = calendar) =>
    query<V>(bindings, metric, clock, { ...selection, ...change }, unit, aligned)
  const selected = (): Selection => {
    if (interval === undefined) {
      return selection
    }
    const size = (intervals as Partial<Record<Interval, number>>)[interval]

    return calendar || selection.timezone || size === undefined
      ? { ...selection, calendar: interval }
      : { ...selection, interval: size }
  }
  const toSQL = () => compile(bindings, metric, selected(), clock().getTime())

  return {
    groupBy(...fields: string[]) {
      return next({ group: fields })
    },
    last(range: Duration) {
      return next({ span: seconds(range) })
    },
    interval(unit: Interval) {
      if (!Object.hasOwn(calendarIntervals, unit)) {
        throw new Error('invalid_interval')
      }

      return next({}, unit, false)
    },
    calendarInterval(unit: CalendarInterval) {
      if (!Object.hasOwn(calendarIntervals, unit)) {
        throw new Error('invalid_interval')
      }

      return next({}, unit, true)
    },
    timezone(zone: string) {
      if (typeof zone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone)) {
        throw new Error('invalid_timezone')
      }

      try {
        new Intl.DateTimeFormat('en', { timeZone: zone })
      } catch {
        throw new Error('invalid_timezone')
      }

      return next({ timezone: zone })
    },
    compare(period: 'previous') {
      if (period !== 'previous') {
        throw new Error('invalid_comparison')
      }

      return next({ compare: true })
    },
    rolling(window: Duration) {
      return next({ rolling: seconds(window) })
    },
    cumulative() {
      return next({ cumulative: true })
    },
    get unit() {
      const definition = resolveMetric(bindings, metric)
      const sources = metricBindings(bindings, stepsOf(definition).map((step) => step.channel))

      return unitOf(sources, definition)
    },
    toSQL,
    run(store) {
      return read<V>(store, toSQL())
    },
    async replay(store, input) {
      const definition = resolveMetric(bindings, metric)
      const sources = metricBindings(bindings, stepsOf(definition).map((step) => step.channel))
      if (sources.length !== 1) {
        throw new Error('metric_cross_channel_replay')
      }
      const fixtures = structuredClone(input)
      const report = await verifyRows(sources[0]!, fixtures)
      if (!report.passed) {
        throw Object.assign(new Error('fixture_row_mismatch'), { report })
      }

      return read<V>(store, compile(bindings, metric, selected(), clock().getTime(), fixtures))
    },
  }
}

/** Scope queries to one resolved app and ClickHouse endpoint. */
export function analytics(bindings: Bindings, clock = () => new Date()) {
  function select<M extends Metric>(metric: M): Query<ValueFor<M['kind']>>
  function select(metric: string): Query

  function select(definition: Metric | string): Query {
    return query(bindings, typeof definition === 'string' ? resolveMetric(bindings, definition) : definition, clock, { group: [] })
  }

  return { query: select }
}

export { verifyRows, type RowFixture } from './fixtures.js'
