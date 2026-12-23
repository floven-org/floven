import type { Channel } from '../model.js'
import { and, isPredicate, type Predicate } from './filters.js'

export type Duration = `${number}${'s' | 'm' | 'h' | 'd' | 'w'}`

/** An event and its equality filters. No credentials or raw SQL. */
export interface Step {
  channel: string
  event: string
  filters: Readonly<Record<string, boolean | string | number>>
  predicate?: Predicate
}

declare const props: unique symbol

export interface EventRef<P> extends Step {
  readonly [props]?: P
  where(filters: Partial<P> | Predicate<P>): EventRef<P>
}

type Input = { event: string; properties: unknown }

type References<I extends Input> = {
  [K in I['event']]: EventRef<Extract<I, { event: K }>['properties']>
}

/** Builds typed selectors without sending or registering events. */
export function events<C extends Channel & { readonly $inferInput: Input }>(channel: C) {
  function ref(event: string, filters: Step['filters'], predicate?: Predicate) {
    return {
      channel: channel.name,
      event,
      filters,
      ...(predicate ? { predicate } : {}),
      where(next: Step['filters'] | Predicate): Step {
        if (isPredicate(next)) {
          return ref(event, filters, predicate ? and(predicate, next) : next)
        }

        return ref(event, { ...filters, ...next } as Step['filters'], predicate)
      },
    }
  }

  return Object.fromEntries(
    Object.keys(channel.describe().events).map((event) => [event, ref(event, {})]),
  ) as unknown as References<C['$inferInput']>
}

export type Keys<S extends Step> = S extends EventRef<infer P> ? keyof P & string : string

export type NumericKey<S extends Step> =
  S extends EventRef<infer P>
    ? {
      [K in keyof P]-?: NonNullable<P[K]> extends number ? K : never
    }[keyof P] &
        string
    : string

export type AggregateKind = 'count' | 'distinct' | 'sum' | 'avg' | 'min' | 'max' | 'percentile' | 'correlation'

export interface Aggregate<K extends AggregateKind = AggregateKind> {
  kind: K
  step: Step
  field?: string
  other?: string
  quantile?: number
}

export type BreakdownKind = 'distribution' | 'top' | 'histogram'

export interface Breakdown<K extends BreakdownKind = BreakdownKind> {
  kind: K
  step: Step
  field: string
  limit: number
  width?: number
}

export interface Formula {
  kind: 'formula'
  left: Scalar | number
  operator: '+' | '-' | '*' | '/'
  right: Scalar | number
}

export interface MetricRef {
  kind: 'metricRef'
  name: string
}

export interface Conversion {
  kind: 'conversion'
  metric: Scalar
  from: string
  to: string
  factor?: number
}

export type Scalar = Aggregate | Formula | MetricRef | Conversion

export type JourneyKind =
    | 'funnel'
    | 'sequence'
    | 'timeBetween'
    | 'paths'
    | 'retention'
    | 'stickiness'
    | 'frequency'
    | 'cohort'
    | 'lifecycle'
    | 'attribution'

export interface Journey<K extends JourneyKind = JourneyKind> {
  kind: K
  steps: readonly Step[]
  by: string
  same?: string
  orderBy?: string
  seconds: number
  limit: number
  model: 'first' | 'last' | 'linear'
  field?: string
}

export type Metric = Scalar | Journey | Breakdown

export function seconds(value: Duration) {
  const match = /^([1-9]\d*)([smhdw])$/.exec(value)
  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }
  const n = match && Number(match[1]) * units[match[2]!]!

  if (!n || !Number.isSafeInteger(n) || n > 2147483647) {
    throw new Error('invalid_duration')
  }

  return n
}

/** Keep definitions portable for snapshots, CLI and generated reports. */
export function select({ channel, event, filters, predicate }: Step): Step {
  return { channel, event, filters: { ...filters }, ...(predicate ? { predicate: structuredClone(predicate) } : {}) }
}

export function stepsOf(metric: Metric | number): readonly Step[] {
  if (typeof metric === 'number') {
    return []
  }
  if (metric.kind === 'formula') {
    return [...stepsOf(metric.left), ...stepsOf(metric.right)]
  }

  if (metric.kind === 'conversion') {
    return stepsOf(metric.metric)
  }
  if (metric.kind === 'metricRef') {
    return []
  }

  return 'steps' in metric ? metric.steps : [metric.step]
}
