import { identifier } from '../channel.js'
import type { Journey, Step } from './types.js'

const sqlLiteral = (value: string) => "'" + value.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"

const dimensions = '_segment, _bucket, _period'

export interface FieldAccess {
  numeric: (key: string) => string
  property: (key: string) => string
  present: (key: string) => string
}

/** Compile a journey over a filtered, deduplicated event source. */
export function journeySql(
  m: Journey,
  source: string,
  predicate: (step: Step) => string,
  access: FieldAccess = {
    numeric: (key) => `toInt64OrNull(properties['${identifier(key)}'])`,
    property: (key) => `properties['${identifier(key)}']`,
    present: (key) => `mapContains(properties, '${identifier(key)}')`,
  },
  timezone = 'UTC',
): string {
  const tz = sqlLiteral(timezone)
  const steps = m.steps.map((step) => '(' + predicate(step) + ')')
  const selected = steps.join(' OR ')
  const keys = m.same === undefined ? [m.by] : [...new Set([m.by, m.same])]
  const identity = keys.map((key) => access.property(key))
  const millis = m.seconds * 1_000
  const events = `SELECT * FROM ${source}
    WHERE ${keys.map((key) => access.present(key) + ' AND ' + access.property(key) + " != ''").join(' AND ')} AND (${selected})`
  const subjects = (columns: string) => `SELECT ${dimensions}, ${columns}
    FROM (${events})
    GROUP BY ${dimensions}, ${identity.join(', ')}`
  const aggregate = (value: string, rows: string) =>
    `SELECT ${dimensions}, ${value} AS value FROM (${rows}) GROUP BY ${dimensions}`
  // A nested tuple keeps the timestamp and payload positions stable in arrayFold.
  const tie = m.orderBy === undefined
    ? 'event_id'
    : `(${access.numeric(m.orderBy)}, event_id)`
  const timeline = (columns: string) =>
    subjects(`arraySort(
    groupArray((toUnixTimestamp64Milli(occurred_at), ${tie}, ${columns}))) AS timeline`)

  switch (m.kind) {
    case 'funnel':
    case 'sequence': {
      const rows = timeline(`[${steps.join(', ')}]`)
      // Track the latest start that reached each step. A later start always has
      // at least as much time left, and each event reads only the previous state.
      const progress = `SELECT ${dimensions}, arrayFold((state, event, position) ->
        arrayMap((previous, step) ->
          if(event.3[step] AND (step = 1 OR
            (state[step - 1] > 0 AND event.1 - (timeline[state[step - 1]]).1 <= ${millis})),
            if(step = 1, position, state[step - 1]), previous),
          state, arrayEnumerate(state)),
        timeline, arrayEnumerate(timeline), arrayWithConstant(${steps.length}, toUInt32(0))) AS reached
        FROM (${rows})`

      return aggregate(
        m.kind === 'funnel'
          ? 'sumForEach(arrayMap(position -> toUInt64(position > 0), reached))'
          : 'countIf(reached[-1] > 0)',
        progress,
      )
    }
    case 'timeBetween': {
      const rows = timeline(`${steps[0]}, ${steps[1]}`)
      const durations = `SELECT ${dimensions},
        arrayFirstIndex(e -> e.3, timeline) AS first_start,
        arrayFirstIndex((e, position) -> e.4 AND position > first_start, timeline, arrayEnumerate(timeline)) AS first_end,
        (timeline[first_end]).1 - (timeline[first_start]).1 AS elapsed
        FROM (${rows})`

      return aggregate(
        `avgOrNullIf(elapsed, first_start > 0 AND first_end > 0 AND elapsed <= ${millis})`,
        durations,
      )
    }
    case 'paths': {
      const paths = `SELECT ${dimensions}, arrayMap(e -> e.3, timeline) AS path FROM (${timeline('event_name')})`
      const counts = `SELECT ${dimensions}, path, count() AS subjects FROM (${paths})
        GROUP BY ${dimensions}, path`

      return aggregate(
        `arraySlice(arraySort(entry -> (-toInt64(entry.2), entry.1), groupArray((path, subjects))), 1, ${m.limit})`,
        counts,
      )
    }
    case 'retention': {
      const rows = subjects(`countIf(${steps[0]}) AS starts,
        minIf(toUnixTimestamp64Milli(occurred_at), ${steps[0]}) AS started_at,
        maxIf(toUnixTimestamp64Milli(occurred_at), ${steps[1]}) AS returned_at,
        countIf(${steps[1]}) AS returns,
        max(toUnixTimestamp64Milli(_until)) AS until_ms`)
      const mature = `starts > 0 AND started_at + ${millis} < until_ms`

      return aggregate(
        `countIf(${mature} AND returns > 0 AND returned_at >= started_at + ${millis}) / nullIf(countIf(${mature}), 0)`,
        rows,
      )
    }
    case 'stickiness':
      return aggregate(
        'avg(active_days)',
        subjects(`uniqExact(toDate32(occurred_at, ${tz})) AS active_days`),
      )
    case 'frequency':
      return aggregate('avg(event_count)', subjects('count() AS event_count'))
    case 'cohort': {
      const rows = subjects(`toString(toDate32(min(occurred_at), ${tz})) AS day`)
      const counts = `SELECT ${dimensions}, day, count() AS subjects FROM (${rows})
        GROUP BY ${dimensions}, day`

      return aggregate('arraySort(groupArray((day, subjects)))', counts)
    }
    case 'lifecycle': {
      const age = 'toUnixTimestamp64Milli(_until) - toUnixTimestamp64Milli(occurred_at)'
      const rows = subjects(`countIf(${age} <= ${millis}) > 0 AS active_now,
        countIf(${age} > ${millis} AND ${age} <= ${millis * 2}) > 0 AS active_before,
        countIf(${age} > ${millis * 2}) > 0 AS active_earlier`)

      return aggregate(
        `[countIf(active_now),
        countIf(active_now AND NOT active_before AND NOT active_earlier),
        countIf(active_now AND active_before),
        countIf(active_now AND NOT active_before AND active_earlier),
        countIf(NOT active_now AND active_before)]`,
        rows,
      )
    }
    case 'attribution': {
      const rows = timeline(
        `${steps[0]} AND ${access.present(m.field!)}, ${steps[1]}, ${access.property(m.field!)}`,
      )
      const conversions = `SELECT ${dimensions}, timeline,
        arrayJoin(arrayFilter(position -> (timeline[position]).4, arrayEnumerate(timeline))) AS conversion
        FROM (${rows})`
      const touches = `SELECT ${dimensions}, arrayMap(position -> (timeline[position]).5,
        arrayFilter(position -> position < conversion AND (timeline[position]).3 AND
          (timeline[conversion]).1 - (timeline[position]).1 <= ${millis}, arrayEnumerate(timeline))) AS touches
        FROM (${conversions})`
      let credited = 'touches'
      if (m.model !== 'linear') {
        const position = m.model === 'first' ? 1 : -1
        credited = `arraySlice(touches, ${position}, 1)`
      }
      const credits = `SELECT ${dimensions}, arrayJoin(${credited}) AS touch,
        1.0 / ${m.model === 'linear' ? 'length(touches)' : '1'} AS credit FROM (${touches})`
      const totals = `SELECT ${dimensions}, touch, sum(credit) AS total FROM (${credits})
        GROUP BY ${dimensions}, touch`

      return aggregate('arraySort(entry -> (-entry.2, entry.1), groupArray((touch, total)))', totals)
    }
  }
}
