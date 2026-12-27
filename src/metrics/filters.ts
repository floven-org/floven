export type FilterValue = string | number | boolean

type RangeOperator = 'gt' | 'gte' | 'lt' | 'lte'

type Range<K extends string = string> = { op: RangeOperator; key: K; value: number }

type Between<K extends string = string> = { op: 'between'; key: K; lower: number; upper: number }

type In<K extends string = string, V = FilterValue> = { op: 'in'; key: K; values: readonly V[] }

type ForProperties<P> = {
  [K in keyof P & string]:
    | (NonNullable<P[K]> extends number ? Range<K> | Between<K> : never)
    | In<K, Extract<NonNullable<P[K]>, FilterValue>>
}[keyof P & string]

interface Logical<P> {
  op: 'and' | 'or'
  filters: readonly P[]
}

export type Predicate<P = never> =
  | ([P] extends [never] ? Range | Between | In : ForProperties<P>)
  | Logical<Predicate<P>>

const comparison = (op: RangeOperator) => <K extends string>(key: K, value: number): Range<K> => ({
  op,
  key,
  value,
})

export const gt = comparison('gt')
export const gte = comparison('gte')
export const lt = comparison('lt')
export const lte = comparison('lte')

export const between = <K extends string>(key: K, lower: number, upper: number): Between<K> => ({
  op: 'between',
  key,
  lower,
  upper,
})

export const oneOf = <K extends string, const V extends FilterValue>(
  key: K,
  values: readonly V[],
): In<K, V> => ({ op: 'in', key, values: [...values] })

export { oneOf as in }

export const and = <const P extends [Predicate, Predicate, ...Predicate[]]>(...filters: P): Logical<P[number]> => ({
  op: 'and',
  filters,
})

export const or = <const P extends [Predicate, Predicate, ...Predicate[]]>(...filters: P): Logical<P[number]> => ({
  op: 'or',
  filters,
})

const fieldOperators = new Set(['gt', 'gte', 'lt', 'lte', 'between', 'in'])
const logicalOperators = new Set(['and', 'or'])

export function isPredicate(value: unknown): value is Predicate {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const op = (value as { op?: unknown }).op
  if (typeof op !== 'string') {
    return false
  }
  if (fieldOperators.has(op)) {
    return typeof (value as { key?: unknown }).key === 'string' &&
      ('value' in value || ('lower' in value && 'upper' in value) || 'values' in value)
  }
  if (logicalOperators.has(op)) {
    return Array.isArray((value as { filters?: unknown }).filters)
  }

  return false
}
