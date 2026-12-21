export function defaultForColumn(type: string): unknown {
  if (type.startsWith('Nullable(') || type === 'LowCardinality(Nullable(String))') {
    return null
  }
  if (type.startsWith('Array(')) {
    return []
  }
  if (type === 'Bool') {
    return false
  }
  if (/^(?:U?Int|Float)/.test(type)) {
    return 0
  }

  return ''
}
