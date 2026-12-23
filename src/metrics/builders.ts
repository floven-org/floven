import { seconds, select } from './types.js'
import type {
  Aggregate,
  Breakdown,
  Conversion,
  Duration,
  EventRef,
  Formula,
  Journey,
  JourneyKind,
  MetricRef,
  Keys,
  NumericKey,
  Scalar,
  Step,
} from './types.js'

export const count = (event: Step): Aggregate<'count'> => ({ kind: 'count', step: select(event) })

export const distinct = <S extends Step>(event: S, field: Keys<S>): Aggregate<'distinct'> => ({
  kind: 'distinct',
  step: select(event),
  field,
})

function numeric<K extends 'sum' | 'min' | 'max' | 'avg'>(kind: K) {
  return <S extends Step>(event: S, field: NumericKey<S>): Aggregate<K> => ({
    kind,
    step: select(event),
    field,
  })
}

export const sum = numeric('sum')
export const min = numeric('min')
export const max = numeric('max')
export const avg = numeric('avg')

/** Exact quantile, expressed as a fraction from 0 to 1. */
export function percentile<S extends Step>(event: S, field: NumericKey<S>, quantile: number): Aggregate<'percentile'> {
  return { kind: 'percentile', step: select(event), field, quantile }
}

export const median = <S extends Step>(event: S, field: NumericKey<S>) => percentile(event, field, 0.5)

/** Pearson correlation on pairs of numbers on the same event. */
export function correlation<S extends Step>(
  event: S,
  field: NumericKey<S>,
  other: NumericKey<S>,
): Aggregate<'correlation'> {
  return { kind: 'correlation', step: select(event), field, other }
}

export const distribution = <S extends Step>(event: S, field: Keys<S>, limit = 100): Breakdown<'distribution'> => ({
  kind: 'distribution',
  step: select(event),
  field,
  limit,
})

export const top = <S extends Step>(event: S, field: Keys<S>, limit = 10): Breakdown<'top'> => ({
  kind: 'top',
  step: select(event),
  field,
  limit,
})

export const histogram = <S extends Step>(
  event: S,
  field: NumericKey<S>,
  width: number,
  limit = 100,
): Breakdown<'histogram'> => ({ kind: 'histogram', step: select(event), field, limit, width })

/** Compose typed aggregates without accepting SQL fragments. */
export function formula(
  left: Scalar | number,
  operator: Formula['operator'],
  right: Scalar | number,
): Formula {
  return { kind: 'formula', left, operator, right }
}

/** Fraction, with null for an empty denominator. */
export const ratio = (numerator: Scalar, denominator: Scalar) => formula(numerator, '/', denominator)

/** Refer to a scalar registered under the same app's metrics. */
export const metricRef = (name: string): MetricRef => ({ kind: 'metricRef', name })

/** Change units using a built-in time scale or an explicit positive factor. */
export const convert = (metric: Scalar, from: string, to: string, factor?: number): Conversion => ({
  kind: 'conversion',
  metric,
  from,
  to,
  ...(factor === undefined ? {} : { factor }),
})

type CommonKey<S extends Step> = keyof (S extends EventRef<infer P> ? P : Record<string, unknown>) &
  string

type Identity<S extends Step = Step> = { by: CommonKey<S>; same?: CommonKey<S> }

type Window<S extends Step> = Identity<S> & { within: Duration }

function journey<K extends JourneyKind>(
  kind: K,
  steps: readonly Step[],
  options: Identity & { orderBy?: string },
  duration?: Duration,
): Journey<K> {
  return {
    kind,
    steps: steps.map(select),
    by: options.by,
    same: options.same,
    ...(options.orderBy === undefined ? {} : { orderBy: options.orderBy }),
    seconds: duration === undefined ? 0 : seconds(duration),
    limit: 10,
    model: 'last',
  }
}

type RequiredNumbers<P> = { [K in keyof P as P[K] extends number ? K : never]: P[K] }

type OrderedWindow<S extends Step> = Window<S> & {
  orderBy?: keyof (S extends EventRef<infer P> ? RequiredNumbers<P> : Record<string, number>) & string
}

export const funnel = <S extends Step>(steps: readonly S[], options: OrderedWindow<NoInfer<S>>) =>
  journey('funnel', steps, options, options.within)

export const sequence = <S extends Step>(steps: readonly S[], options: OrderedWindow<NoInfer<S>>) =>
  journey('sequence', steps, options, options.within)

export const timeBetween = <S extends Step, T extends Step>(start: S, end: T, options: Window<S | T>) =>
  journey('timeBetween', [start, end], options, options.within)

export const paths = <S extends Step>(
  steps: readonly S[],
  options: Identity<NoInfer<S>> & { limit?: number },
): Journey<'paths'> => ({ ...journey('paths', steps, options), limit: options.limit ?? 10 })

export const retention = <S extends Step, T extends Step>(
  start: S,
  back: T,
  options: Identity<S | T> & { after: Duration },
) => journey('retention', [start, back], options, options.after)

export const stickiness = <S extends Step>(event: S, options: Identity<S>) =>
  journey('stickiness', [event], options)
export const frequency = <S extends Step>(event: S, options: Identity<S>) =>
  journey('frequency', [event], options)
export const cohort = <S extends Step>(event: S, options: Identity<S>) =>
  journey('cohort', [event], options)

export const lifecycle = <S extends Step>(event: S, options: Identity<S> & { window: Duration }) =>
  journey('lifecycle', [event], options, options.window)

export function attribution<S extends Step, T extends Step>(
  touch: S,
  convert: T,
  options: Window<S | T> & { field: Keys<S>; model?: Journey['model'] },
): Journey<'attribution'> {
  return {
    ...journey('attribution', [touch, convert], options, options.within),
    model: options.model ?? 'last',
    field: options.field,
  }
}
