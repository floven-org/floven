import { identifier } from '../channel.js'
import type { Binding } from '../model.js'
import { deduplicated } from '../sql.js'
import type { Predicate } from './filters.js'
import type { RowFixture } from './fixtures.js'
import { type FieldAccess, journeySql } from './journeys.js'
import { type Bindings, metricBindings, resolveMetric } from './resolve.js'
import type { Breakdown, Metric, Scalar, Step } from './types.js'
import { stepsOf } from './types.js'
import { conversionFactor } from './units.js'
import { inspectMetric } from './validate.js'

export interface Selection {
  group: string[]
  span?: number
  interval?: number
  calendar?: CalendarInterval
  timezone?: string
  compare?: boolean
  rolling?: number
  cumulative?: boolean
}

export const calendarIntervals = {
  minute: ['MINUTE', 'addMinutes', 60],
  hour: ['HOUR', 'addHours', 3600],
  day: ['DAY', 'addDays', 22 * 3600],
  week: ['WEEK', 'addWeeks', 6 * 86400],
  month: ['MONTH', 'addMonths', 27 * 86400],
  quarter: ['QUARTER', 'addQuarters', 89 * 86400],
  year: ['YEAR', 'addYears', 364 * 86400],
} as const

export type CalendarInterval = keyof typeof calendarIntervals

const dimensions = '_segment, _bucket, _period'

interface SqlFieldAccess extends FieldAccess {
  selectCols: (b: Binding) => string
  outerCols: () => string
}

function isNumericType(type: string): boolean {
  return /^(?:Nullable\()?(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64))\)?$/.test(type)
}

function isStringType(type: string): boolean {
  return /^(?:LowCardinality\()?(?:Nullable\()?String\)?\)?$/.test(type)
}

const isNullableType = (type: string) =>
  type.startsWith('Nullable(') || type === 'LowCardinality(Nullable(String))'

const promotedStringExpr = (col: string, type: string) => {
  if (isNullableType(type)) {
    return 'ifNull(toString(`' + col + "`), '')"
  }
  if (type.startsWith('Array(')) {
    return 'toJSONString(`' + col + '`)'
  }

  return 'toString(`' + col + '`)'
}

const promotedPresentExpr = (col: string, type: string) => {
  if (isNullableType(type)) {
    return 'isNotNull(`' + col + '`)'
  }
  if (type.startsWith('Array(')) {
    return 'notEmpty(`' + col + '`)'
  }
  if (isStringType(type)) {
    return '`' + col + "` != ''"
  }

  return '1'
}

function buildFieldAccess(bindings: readonly Binding[], synthetic: boolean): SqlFieldAccess {
  const promoted = new Map<string, string | 'mixed'>()

  if (!synthetic) {
    const names = new Set<string>()

    for (const b of bindings) {
      for (const col of Object.keys(b.channel.storage?.columns ?? {})) {
        names.add(col)
      }
    }

    for (const col of names) {
      const types = bindings.map((b) => b.channel.storage?.columns?.[col])
      const first = types[0]
      if (first && types.every((t) => t === first)) {
        promoted.set(col, first)
      } else {
        promoted.set(col, 'mixed')
      }
    }
  }

  const propExpr = (key: string) => {
    const safe = identifier(key)
    const kind = promoted.get(safe)
    if (!kind) {
      return "properties['" + safe + "']"
    }
    if (kind === 'mixed') {
      return '`_p_' + safe + '`'
    }

    return promotedStringExpr(safe, kind)
  }

  const presentExpr = (key: string) => {
    const safe = identifier(key)
    const kind = promoted.get(safe)
    if (!kind) {
      return "mapContains(properties, '" + safe + "')"
    }
    if (kind === 'mixed') {
      return '`_has_' + safe + '` = 1'
    }

    return promotedPresentExpr(safe, kind)
  }

  const numericExpr = (key: string) => {
    const safe = identifier(key)
    const kind = promoted.get(safe)
    if (kind && kind !== 'mixed' && isNumericType(kind)) {
      // Native casts propagate NULL. The OrNull parser accepts only text.
      return 'toInt64(`' + safe + '`)'
    }

    return 'toInt64OrNull(' + propExpr(safe) + ')'
  }

  const selectCols = (b: Binding) => {
    if (!promoted.size) {
      return ''
    }
    const parts: string[] = []

    for (const [col, kind] of promoted) {
      if (kind !== 'mixed') {
        parts.push('`' + col + '`')
      } else {
        const localType = b.channel.storage?.columns?.[col]
        if (localType) {
          const val = promotedStringExpr(col, localType)
          const has = 'toUInt8(' + promotedPresentExpr(col, localType) + ')'
          parts.push(`${val} AS \`_p_${col}\``, `${has} AS \`_has_${col}\``)
        } else {
          parts.push(
            `properties['${col}'] AS \`_p_${col}\``,
            `toUInt8(mapContains(properties, '${col}')) AS \`_has_${col}\``,
          )
        }
      }
    }

    return ', ' + parts.join(', ')
  }

  const outerCols = () => {
    if (!promoted.size) {
      return ''
    }
    const parts: string[] = []

    for (const [col, kind] of promoted) {
      if (kind !== 'mixed') {
        parts.push('`' + col + '`')
      } else {
        parts.push('`_p_' + col + '`', '`_has_' + col + '`')
      }
    }

    return ', ' + parts.join(', ')
  }

  return { property: propExpr, present: presentExpr, numeric: numericExpr, selectCols, outerCols }
}

// Encode arbitrary enum/token literals as bytes. Never splice a filter value into SQL.
function literal(value: string | number | boolean) {
  const bytes = new TextEncoder().encode(String(value))
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

  return "unhex('" + hex + "')"
}

function predicateSql(expression: Predicate, access: SqlFieldAccess): string {
  if (!('key' in expression)) {
    const operator = expression.op === 'and' ? ' AND ' : ' OR '

    return '(' + expression.filters.map((f) => predicateSql(f, access)).join(operator) + ')'
  }
  const { key } = expression
  const numeric = access.numeric(key)
  let sql: string

  switch (expression.op) {
    case 'in':
      sql = access.property(key) + ' IN (' + expression.values.map(literal).join(', ') + ')'
      break
    case 'between':
      sql = numeric + ' BETWEEN ' + expression.lower + ' AND ' + expression.upper
      break
    default: {
      const operator = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[expression.op]
      sql = numeric + ' ' + operator + ' ' + expression.value
    }
  }

  return '(' + access.present(key) + ' AND ifNull(' + sql + ', false))'
}

function buildPredicate(step: Step, access: SqlFieldAccess) {
  return [
    '_channel = ' + literal(step.channel),
    "event_name = '" + identifier(step.event) + "'",
    ...(step.predicate ? [predicateSql(step.predicate, access)] : []),
    ...Object.entries(step.filters).map(
      ([key, value]) => access.present(key) + ' AND ' + access.property(key) + ' = ' + literal(value),
    ),
  ].join(' AND ')
}

function scalar(m: Scalar | number, access: SqlFieldAccess): string {
  if (typeof m === 'number') {
    return String(m)
  }
  if (m.kind === 'formula') {
    const left = scalar(m.left, access)
    const right = scalar(m.right, access)
    if (m.operator === '/') {
      return `(${left} / nullIf(${right}, 0))`
    }

    return `(toFloat64(${left}) ${m.operator} ${right})`
  }
  if (m.kind === 'conversion') {
    return `(toFloat64(${scalar(m.metric, access)}) * ${conversionFactor(m)})`
  }
  if (m.kind === 'metricRef') {
    throw new Error('metric_unresolved_reference')
  }
  const condition = buildPredicate(m.step, access)
  if (m.kind === 'count') {
    return `countIf(${condition})`
  }
  const raw = access.property(m.field!)
  const filter = condition + ' AND ' + access.present(m.field!)
  if (m.kind === 'distinct') {
    return `uniqExactIf(${raw}, ${filter})`
  }
  const value = access.numeric(m.field!)

  switch (m.kind) {
    case 'percentile':
      return `quantileExactOrNullIf(${m.quantile})(${value}, ${filter})`
    case 'correlation':
      return `corrStableOrNullIf(${value}, ${access.numeric(m.other!)}, ${filter} AND ${access.present(m.other!)})`
    case 'sum':
    case 'min':
    case 'max':
    case 'avg':
      return `${m.kind}OrNullIf(${value}, ${filter})`
    default:
      throw new Error('invalid_aggregate')
  }
}

function breakdown(m: Breakdown, source: string, access: SqlFieldAccess) {
  let key = access.property(m.field)
  if (m.kind === 'histogram') {
    key = `floor(${access.numeric(m.field)} / ${m.width}) * ${m.width}`
  }
  const order = m.kind === 'top' ? '(-toInt64(x.2), x.1)' : 'x.1'

  return `SELECT ${dimensions},
    arraySlice(arraySort(x -> ${order}, groupArray((label, n))), 1, ${m.limit}) AS value
    FROM (SELECT ${dimensions}, ${key} AS label, count() AS n FROM ${source}
      WHERE ${buildPredicate(m.step, access)} AND ${access.present(m.field)}
      GROUP BY ${dimensions}, label) GROUP BY ${dimensions}`
}

// Only verified synthetic inputs reach this source. Conflicting duplicates are rejected
// before the query, so selecting one row per physical key matches FINAL.
function syntheticSource(b: Binding, fixtures: readonly RowFixture[]) {
  const unique = new Map<string, string>()

  for (const { input, expected } of fixtures) {
    const ms = Date.parse(input.occurredAt)
    const properties = Object.entries(expected).flatMap(([k, v]) => [literal(k), literal(v)])
    unique.set(
      JSON.stringify([ms, input.id]),
      `(${literal(input.id)}, ${literal(input.event)}, toInt64(${ms}), CAST(map(${properties.join(',')}), 'Map(String,String)'))`,
    )
  }

  return `SELECT r.1 AS event_id, r.2 AS event_name, fromUnixTimestamp64Milli(r.3, 'UTC') AS occurred_at,
    r.4 AS properties, ${literal(b.retentionClass!)} AS retention_class
    FROM (SELECT arrayJoin([${[...unique.values()].join(',')}]) AS r)`
}

const at = (v: string | number) => 'fromUnixTimestamp64Milli(' + v + ", 'UTC')"

function scopedSource(
  b: Binding,
  names: readonly string[],
  earliest: number,
  end: number,
  group: readonly string[],
  access: SqlFieldAccess,
  fixtures?: readonly RowFixture[],
) {
  const from = fixtures ? syntheticSource(b, fixtures) : deduplicated(b)
  const localPresent = (k: string) => {
    const safe = identifier(k)
    const localType = fixtures ? undefined : b.channel.storage?.columns?.[safe]
    if (!localType) {
      return "mapContains(properties, '" + safe + "')"
    }

    return promotedPresentExpr(safe, localType)
  }

  return `SELECT event_id, event_name, occurred_at, properties${access.selectCols(b)}, ${literal(b.channel.name)} AS _channel
    FROM (${from})
    WHERE occurred_at >= ${at(earliest)} AND occurred_at < ${at(end)}
      AND retention_class = ${literal(b.retentionClass!)}${names.length ? ' AND event_name IN (' + names.map(literal).join(', ') + ')' : ''}${group.map((k) => ' AND ' + localPresent(k)).join('')}`
}

function windowSQL(s: Selection, start: number, end: number, span: number, interval: number) {
  const period = s.compare ? `toUInt8(occurred_at < ${at(start)})` : 'toUInt8(0)'
  if (s.calendar) {
    const [unit, add] = calendarIntervals[s.calendar]
    const zone = literal(s.timezone ?? 'UTC')
    const bucket = `toStartOfInterval(occurred_at, INTERVAL 1 ${unit}, ${zone})`
    const until = `least(toTimeZone(${add}(toDateTime64(_bucket, 3, ${zone}), 1), 'UTC'),
      ${at(`${end} - toInt64(_period) * ${span * 1000}`)})`

    // Month boundaries can be Date values. Interpret midnight in the selected zone before converting to UTC.
    return { period, bucket: `toTimeZone(toDateTime64(${bucket}, 3, ${zone}), 'UTC')`, until }
  }

  const buckets = span / interval
  const copies = s.cumulative ? buckets : (s.rolling ?? interval) / interval
  if (copies > 366) {
    throw new Error('too_many_window_buckets')
  }
  const base = `(${start} - toInt64(_period) * ${span * 1000})`
  const index = `intDiv(toUnixTimestamp64Milli(occurred_at) - ${base}, ${interval * 1000})`
  // Expand observation windows before aggregation to preserve distinct counts and quantiles.
  const offset =
    copies === 1 ? '0' : `arrayJoin(range(toUInt32(least(${copies}, ${buckets} - ${index}))))`
  const bucket = at(`${base} + (${index} + ${offset}) * ${interval * 1000}`)

  return { period, bucket, until: `addSeconds(_bucket, ${interval})` }
}

function eventSource(
  bindings: readonly Binding[],
  m: Metric,
  s: Selection,
  end: number,
  ttl: number,
  access: SqlFieldAccess,
  fixtures?: readonly RowFixture[],
) {
  const span = s.span ?? Math.floor(ttl / (s.compare ? 2 : 1))
  const interval = s.interval ?? span
  if (span * (s.compare ? 2 : 1) > ttl) {
    throw new Error('query_exceeds_retention')
  }
  if (!Number.isSafeInteger(end) || (!s.calendar && (interval > span || span % interval))) {
    throw new Error('invalid_query_range')
  }
  const observation = s.calendar ? Math.min(span, calendarIntervals[s.calendar][2]) : interval
  if ('steps' in m && m.seconds * (m.kind === 'lifecycle' ? 2 : 1) >= observation) {
    throw new Error('query_window_too_short')
  }
  if ((s.rolling || s.cumulative) && (!s.interval || s.calendar || (s.rolling && s.cumulative) || 'steps' in m)) {
    throw new Error('invalid_aggregation_window')
  }
  if (s.rolling && (s.rolling % interval || s.rolling > span)) {
    throw new Error('invalid_rolling_window')
  }
  const start = end - span * 1000
  const earliest = s.compare ? start - span * 1000 : start
  const segment = s.group.length
    ? '[' + s.group.map((k) => access.property(k)).join(', ') + ']'
    : "CAST([], 'Array(String)')"
  const steps = stepsOf(m)
  const from = bindings
    .map((b) => {
      const names = [
        ...new Set(steps.filter((step) => step.channel === b.channel.name).map((step) => step.event)),
      ]

      return scopedSource(b, names, earliest, end, s.group, access, fixtures)
    })
    .join(' UNION ALL ')
  const { period, bucket, until } = windowSQL(s, start, end, span, interval)

  return `(SELECT event_id, event_name, occurred_at, properties${access.outerCols()}, _channel, ${segment} AS _segment,
    ${period} AS _period, ${bucket} AS _bucket, ${until} AS _until FROM (${from}))`
}

/** Compile only after checking identifiers, contract dependencies and available history. */
export function compile(
  input: Bindings,
  definition: Metric,
  s: Selection,
  end: number,
  fixtures?: readonly RowFixture[],
) {
  const { issues, history } = inspectMetric(input, definition, s.group)
  if (issues.length) {
    throw Object.assign(new Error(issues[0]!.code), { issues })
  }
  const m = resolveMetric(input, definition)
  const bindings = metricBindings(input, stepsOf(m).map((step) => step.channel))
  if (fixtures && bindings.length !== 1) {
    throw new Error('metric_cross_channel_replay')
  }
  const access = buildFieldAccess(bindings, Boolean(fixtures))
  const source = eventSource(bindings, m, s, end, history, access, fixtures)
  let sql: string
  if ('steps' in m) {
    sql = journeySql(m, source, (step) => buildPredicate(step, access), access, s.timezone ?? 'UTC')
  } else if ('limit' in m) {
    sql = breakdown(m, source, access)
  } else {
    sql = `SELECT ${dimensions}, ${scalar(m, access)} AS value FROM ${source} GROUP BY ${dimensions}`
  }

  return `SELECT _segment AS segment, _bucket AS bucket,
    if(_period = 1, 'previous', 'current') AS period, value
    FROM (${sql}) ORDER BY _bucket, _segment, _period
    SETTINGS output_format_json_quote_64bit_integers = 0
    FORMAT JSONEachRow`
}
