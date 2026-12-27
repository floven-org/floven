export function defaultForColumn(type: string): unknown {
  if (type.startsWith('Nullable(') || type === 'LowCardinality(Nullable(String))') {
    return null
  }
  if (type.startsWith('Array(')) {
    return []
  }
  if (type.startsWith('Map(')) {
    return {}
  }
  if (type === 'Bool') {
    return false
  }
  if (/^(?:U?Int|Float)/.test(type)) {
    return 0
  }
  if (type === 'UUID') {
    return '00000000-0000-0000-0000-000000000000'
  }
  if (type === 'Date' || type === 'Date32') {
    return '1970-01-01'
  }
  if (type.startsWith('DateTime')) {
    return '1970-01-01T00:00:00.000Z'
  }

  return ''
}
