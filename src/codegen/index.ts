import { constants } from 'node:fs'
import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { ChannelDescription, Field } from '../model.js'
import { dartDiskQueue, dartPackage, dartRuntime } from './dart.js'
import { goModule, goRuntime } from './go.js'
import { kotlinFileQueue, kotlinPackage, kotlinRuntime, kotlinSettings } from './kotlin.js'
import { rustCargoToml, rustRuntime } from './rust.js'
import { swiftPackage, swiftRuntime } from './swift.js'
import { typescriptRuntime } from './typescript.js'

const targets = ['typescript', 'swift', 'kotlin', 'dart', 'go', 'rust', 'json-schema'] as const

type Target = (typeof targets)[number]

export type GeneratedClientFile = { path: string; source: string }

export type ClientGenerator = (
  descriptions: readonly ChannelDescription[],
) => readonly GeneratedClientFile[] | Promise<readonly GeneratedClientFile[]>

const aliases: ReadonlyMap<string, Target> = new Map([
  ['android', 'kotlin'],
  ['kmp', 'kotlin'],
  ['flutter', 'dart'],
  ['golang', 'go'],
  ['rs', 'rust'],
  ['react-native', 'typescript'],
  ['web', 'typescript'],
  ['ts', 'typescript'],
])

const maximumInteger = Number.MAX_SAFE_INTEGER
const sdkVersion = '0.3.1'
const wireVersion = 1
const idPattern = '^[A-Za-z0-9_-]{1,128}(?![\\s\\S])'
const utcPattern = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$'
const identifierPattern = /^[A-Za-z_][A-Za-z_0-9]{0,99}$/

// Printable ASCII literals, positive character classes, and repetition. The generated
// validators anchor the complete value, so grouping, wildcards and Unicode are unnecessary.
const portablePattern =
  /^\^?(?:(?:[A-Za-z0-9_ :;,@%=/-]|\\[.\\+*?^$()[\]{}|-]|\[[A-Za-z0-9_ \-.:;,@%=/]+\])(?:[+*?]|\{\d+(?:,\d*)?\})?)+\$?$/
const reserved = new Set(
  'abstract actual as associatedtype by catching context dynamicType fallthrough fileprivate func inout precedence precedencegroup protocol repeat rethrow rethrows some any subscript vararg assert async await break by case catch class companion const constructor continue covariant data default defer delete deinit do dynamic else enum expect export extension external factory false final finally for fun get guard if implements import in infix init inline instanceof interface internal is lateinit let native new nil null object of open operator override package private protected public reified required return sealed self set static struct super suspend switch this throw throws true try typealias typeof undefined val var void when where while with yield'.split(
    ' ',
  ),
)

type Model = {
  version: number
  name: string
  type: string
  events: {
    name: string
    method: string
    fields: { key: string; variable: string; type: string; field: Field }[]
  }[]
}

function requireIdentifier(value: string): string {
  if (!identifierPattern.test(value) || Object.hasOwn(Object.prototype, value)) {
    throw new Error('Invalid client identifier')
  }

  return value
}

function upperFirst(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function camel(value: string): string {
  return value.replace(/_+([A-Za-z0-9])/g, (_, letter: string) => letter.toUpperCase())
}

function safeName(name: string): string {
  return /^[A-Za-z]/.test(name) && !reserved.has(name) && !Object.hasOwn(Object.prototype, name)
    ? name
    : `field_${name}`
}

function assertUnique(names: readonly string[], label: string) {
  if (new Set(names).size !== names.length) {
    throw new Error(`Generated ${label} names collide`)
  }
}

function intMin(field: Field) {
  return field.min ?? -maximumInteger
}

function intMax(field: Field) {
  return field.max ?? maximumInteger
}

function tokenMax(field: Field) {
  return field.max ?? 64
}

function itemLimit(field: Field) {
  return field.maxItems ?? 64
}

function scalar(field: Field) {
  return field.kind === 'array' ? field.item! : field
}

function channelVersion(description: ChannelDescription): number {
  const version = description.version ?? 1
  if (!Number.isSafeInteger(version) || version < 1 || version > 2147483647) {
    throw new Error('invalid_contract_version')
  }

  return version
}

function validateField(field: Field, location: string) {
  switch (field.kind) {
    case 'array':
      if (
        field.item && field.item.kind !== 'array' &&
        Number.isInteger(itemLimit(field)) && itemLimit(field) >= 1 && itemLimit(field) <= 256
      ) {
        validateField(field.item, location + '[]')

        return
      }
      break
    case 'boolean':
      return
    case 'int':
      if (
        Number.isSafeInteger(intMin(field)) &&
        Number.isSafeInteger(intMax(field)) &&
        intMin(field) <= intMax(field)
      ) {
        return
      }
      break
    case 'enum':
      if (
        field.values?.length &&
        new Set(field.values).size === field.values.length &&
        field.values.every(
          (value) =>
            typeof value === 'string' &&
            value.length > 0 &&
            value.length <= 128 &&
            !Array.from(value).some(
              (character) => character.length === 1 && /[\uD800-\uDFFF]/.test(character),
            ),
        )
      ) {
        return
      }
      break
    case 'token':
      if (
        field.pattern &&
        field.pattern.length <= 128 &&
        (field.pattern === '[^\\r\\n]+' || portablePattern.test(field.pattern)) &&
        !Array.from(field.pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)).some(
          ([, a, b]) => Number(a) > 1000 || (b !== undefined && b !== '' && Number(b) > 1000),
        ) &&
        Number.isInteger(tokenMax(field)) &&
        tokenMax(field) >= 1 &&
        tokenMax(field) <= 256
      ) {
        try {
          new RegExp(field.pattern)

          return
        } catch {}
      }
      break
  }

  throw new Error(`Unsupported client field at ${location}`)
}

function models(descriptions: readonly ChannelDescription[]): Model[] {
  const result = descriptions.map((description) => {
    const name = requireIdentifier(description.name)
    const channelPrefix = `${name}_`
    const events = Object.entries(description.events).map(([event, shape]) => {
      requireIdentifier(event)
      const shortName = event.startsWith(channelPrefix)
        ? event.slice(channelPrefix.length) || event
        : event
      const method = safeName(camel(shortName))
      const fields = Object.entries(shape).map(([key, field]) => {
        requireIdentifier(key)
        validateField(field, `${name}.${event}.${key}`)

        return {
          key,
          variable: safeName(key),
          type: upperFirst(method) + upperFirst(key) + 'Value',
          field,
        }
      })
      assertUnique(
        fields.map((field) => field.variable),
        'field',
      )

      return { name: event, method, fields }
    })
    if (!events.length) {
      throw new Error('Expected a channel with at least one event')
    }
    assertUnique(
      events.map((event) => event.method),
      'event',
    )
    assertUnique(
      events.flatMap((event) =>
        event.fields.filter((item) => scalar(item.field).kind === 'enum').map((item) => item.type),
      ),
      'enum',
    )

    return {
      version: channelVersion(description),
      name,
      type: upperFirst(safeName(camel(name))) + 'Events',
      events,
    }
  })
  assertUnique(
    result.map((channel) => channel.name.toLowerCase()),
    'channel file',
  )
  assertUnique(
    result.map((channel) => channel.type),
    'channel',
  )
  if (!result.length) {
    throw new Error('Expected at least one channel')
  }

  return result
}

const quote = JSON.stringify

function literal(value: string, target: 'swift' | 'kotlin' | 'dart') {
  if (target === 'swift') {
    return (
      '"' +
      Array.from(value, (character) => {
        const code = character.codePointAt(0)!
        if (code < 32 || code > 126) {
          return `\\u{${code.toString(16)}}`
        }

        return character === '"' || character === '\\' ? '\\' + character : character
      }).join('') +
      '"'
    )
  }
  const json = quote(value).replace(
    /[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )

  return json
    .replace(/\$/g, '\\$')
    .replace(target === 'kotlin' ? /\\(?:\\|f)/g : /$^/, (seq) => (seq === '\\f' ? '\\u000c' : seq))
}

function variants(field: Field) {
  return scalar(field).values!.map((value, index) => {
    const name = camel(value.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, ''))

    return { value, name: `value${index + 1}${upperFirst(name)}` }
  })
}

function tsType(field: Field): string {
  if (field.kind === 'array') {
    return `ReadonlyArray<${tsType(field.item!)}>`
  }
  if (field.kind === 'enum') {
    return field.values!.map((value) => quote(value)).join(' | ')
  }
  if (field.kind === 'int') {
    return 'number'
  }
  if (field.kind === 'token') {
    return 'string'
  }

  return 'boolean'
}

function tsCheck(field: Field, variable: string): string {
  switch (field.kind) {
    case 'enum':
      return `${quote(field.values)}.includes(${variable} as string)`
    case 'int':
      return `typeof ${variable} === "number" && Number.isSafeInteger(${variable}) && ${variable} >= ${intMin(field)} && ${variable} <= ${intMax(field)}`
    case 'token':
      return `typeof ${variable} === "string" && ${variable}.length > 0 && ${variable}.length <= ${tokenMax(field)} && isToken(${variable}, ${quote(field.pattern)})`
    default:
      return `typeof ${variable} === "boolean"`
  }
}

function renderTS(channel: Model): string {
  const methods = channel.events.map((event) => {
    const inputType =
      '{ ' +
      event.fields
        .map(
          ({ key, field }) =>
            `readonly ${quote(key)}${field.optional ? '?' : ''}: ${tsType(field)}`,
        )
        .join('; ') +
      ' }'
    const checks = event.fields
      .map(({ key, field }) => {
        const fieldKey = quote(key)
        const validate = field.kind === 'array'
          ? `const list = properties[${fieldKey}];
      if (!Array.isArray(list) || list.length > ${itemLimit(field)}) invalidProperties();
      const items = [];
      for (let index = 0; index < list.length; index++) {
        const value = list[index];
        if (!(${tsCheck(field.item!, 'value')})) invalidProperties();
        items.push(value);
      }
      values[${fieldKey}] = items;`
          : `const value = properties[${fieldKey}];
      if (!(${tsCheck(field, 'value')})) invalidProperties();
      values[${fieldKey}] = value;`
        if (field.optional) {
          return `    if (owns(properties, ${fieldKey}) && properties[${fieldKey}] !== undefined) {
      ${validate}
    }`
        }

        return `    {
      if (!owns(properties, ${fieldKey})) invalidProperties();
      ${validate}
    }`
      })
      .join('\n')
    const keys = quote(event.fields.map((field) => field.key))

    return `  ${event.method}(identity: Identity, properties: ${inputType}): EncodedEvent {
    if (properties === null || typeof properties !== "object"
      || (Object.getPrototypeOf(properties) !== null && Object.getPrototypeOf(properties) !== Object.prototype)
      || Object.keys(properties).some(key => !(${keys} as string[]).includes(key))) invalidProperties();
    const values: Record<string, unknown> = Object.create(null);
${checks}
    return EncodedEvent.create(${quote(channel.name)}, ${quote(event.name)}, identity, values, ${channel.version});
  },`
  })

  return `export const ${channel.type} = {\n${methods.join('\n\n')}\n} as const;\n`
}

type NativeTarget = 'swift' | 'kotlin' | 'dart'

function nativeType(target: NativeTarget, field: Field, enumType: string): string {
  if (field.kind === 'array') {
    const type = nativeType(target, field.item!, enumType)

    return target === 'swift' ? `[${type}]` : `List<${type}>`
  }

  switch (field.kind) {
    case 'boolean':
      return { swift: 'Bool', kotlin: 'Boolean', dart: 'bool' }[target]
    case 'int':
      return { swift: 'Int', kotlin: 'Long', dart: 'int' }[target]
    case 'token':
      return 'String'
    case 'enum':
      return enumType
    default:
      throw new Error('Unsupported native field')
  }
}

function nativeCheck(target: NativeTarget, field: Field, name: string): string {
  if (field.kind === 'array') {
    const condition = nativeCheck(target, field.item!, 'item')
    const length = { swift: 'count', kotlin: 'size', dart: 'length' }[target]
    const limit = `${name}.${length} <= ${itemLimit(field)}`
    if (!condition) {
      return limit
    }

    const check = {
      swift: `allSatisfy({ item in ${condition} })`,
      kotlin: `all { item -> ${condition} }`,
      dart: `every((item) => ${condition})`,
    }[target]

    return `${limit} && ${name}.${check}`
  }
  if (field.kind === 'int') {
    return target === 'kotlin'
      ? `${name} in ${intMin(field)}L..${intMax(field)}L`
      : `${name} >= ${intMin(field)} && ${name} <= ${intMax(field)}`
  }
  if (field.kind === 'token') {
    const pattern = literal(field.pattern!, target)
    const max = tokenMax(field)

    return {
      swift: `!${name}.isEmpty && ${name}.utf16.count <= ${max} && _flovenIsToken(${name}, ${pattern})`,
      kotlin: `${name}.length in 1..${max} && Regex(${pattern}).matches(${name})`,
      dart: `${name}.isNotEmpty && ${name}.length <= ${max} && _isToken(${name}, ${pattern})`,
    }[target]
  }

  return ''
}

function swiftValue(field: Field, name: string): string {
  switch (field.kind) {
    case 'array':
      return `.array(${name}.map { item in ${swiftValue(field.item!, 'item')} })`
    case 'boolean':
      return `.boolean(${name})`
    case 'int':
      return `.integer(${name})`
    case 'enum':
      return `.text(${name}.rawValue)`
    default:
      return `.text(${name})`
  }
}

function wireValue(target: 'kotlin' | 'dart', field: Field, name: string): string {
  if (field.kind === 'array') {
    const value = wireValue(target, field.item!, 'item')
    if (target === 'kotlin') {
      return `JsonArray(${name}.map { item -> JsonPrimitive(${value}) })`
    }

    return field.item!.kind === 'enum' ? `${name}.map((item) => ${value}).toList()` : name
  }

  return field.kind === 'enum' ? `${name}.wireValue` : name
}

function renderSwift(channel: Model) {
  const enums = channel.events
    .flatMap((event) => event.fields)
    .filter((item) => scalar(item.field).kind === 'enum')
    .map(
      ({ type, field }) =>
        `    public enum ${type}: String, Codable, Sendable {\n${variants(field)
          .map(({ name, value }) => `        case ${name} = ${literal(value, 'swift')}`)
          .join('\n')}\n    }`,
    )
  const methods = channel.events.map((event) => {
    const parameters = event.fields
      .map(
        ({ variable, field, type }) =>
          `, ${variable}: ${nativeType('swift', field, type)}${field.optional ? '? = nil' : ''}`,
      )
      .join('')
    const fields = event.fields
      .map(({ key, variable, field }) => {
        const condition = nativeCheck('swift', field, variable)
        const checks = condition && `guard ${condition} else { throw EventEncodingError.invalidProperties }`
        const value = swiftValue(field, variable)
        const lines = [checks, `_values[${literal(key, 'swift')}] = ${value}`].filter(Boolean)

        return field.optional
          ? `        if let ${variable} {\n${lines.map((line) => '            ' + line).join('\n')}\n        }`
          : lines.map((line) => '        ' + line).join('\n')
      })
      .join('\n')

    return `    public static func ${event.method}(_identity: EventIdentity = EventIdentity()${parameters}) throws -> EncodedEvent {
        ${fields ? 'var' : 'let'} _values: [String: WireValue] = [:]
${fields}
        return try EncodedEvent.create(channel: ${literal(channel.name, 'swift')}, event: ${literal(event.name, 'swift')}, identity: _identity, properties: _values, version: ${channel.version})
    }`
  })

  return `public enum ${channel.type} {\n${[...enums, ...methods].join('\n\n')}\n}\n`
}

function renderKotlin(channel: Model) {
  const enums = channel.events
    .flatMap((event) => event.fields)
    .filter((item) => scalar(item.field).kind === 'enum')
    .map(
      ({ type, field }) =>
        `    enum class ${type}(val wireValue: String) {\n${variants(field)
          .map(({ name, value }) => `        ${name}(${literal(value, 'kotlin')})`)
          .join(',\n')}\n    }`,
    )
  const methods = channel.events.map((event) => {
    const parameters = event.fields
      .map(
        ({ variable, field, type }) =>
          `, ${variable}: ${nativeType('kotlin', field, type)}${field.optional ? '? = null' : ''}`,
      )
      .join('')
    const fields = event.fields
      .map(({ key, variable, field }) => {
        const condition = nativeCheck('kotlin', field, variable)
        const checks = condition && `require(${condition}) { "Invalid event properties" }`
        const value = wireValue('kotlin', field, variable)
        const lines = [checks, `put(${literal(key, 'kotlin')}, ${value})`].filter(Boolean)

        return field.optional
          ? `            if (${variable} != null) {\n${lines.map((line) => '                ' + line).join('\n')}\n            }`
          : lines.map((line) => '            ' + line).join('\n')
      })
      .join('\n')

    return `    fun ${event.method}(_identity: EventIdentity${parameters}): EncodedEvent {
        val _values = buildJsonObject {
${fields}
        }
        return EncodedEvent.create(${literal(channel.name, 'kotlin')}, ${literal(event.name, 'kotlin')}, _identity, _values, ${channel.version})
    }`
  })

  return `object ${channel.type} {\n${[...enums, ...methods].join('\n\n')}\n}\n`
}

function renderDart(channel: Model) {
  const enumName = (type: string) => channel.type + type
  const enums = channel.events
    .flatMap((event) => event.fields)
    .filter((item) => scalar(item.field).kind === 'enum')
    .map(
      ({ type, field }) =>
        `enum ${enumName(type)} {\n${variants(field)
          .map(({ name, value }) => `  ${name}(${literal(value, 'dart')})`)
          .join(
            ',\n',
          )};\n\n  final String wireValue;\n  const ${enumName(type)}(this.wireValue);\n}`,
    )
  const methods = channel.events.map((event) => {
    const parameters = event.fields
      .map(
        ({ variable, field, type }) =>
          `${field.optional ? '' : 'required '}${nativeType('dart', field, enumName(type))}${field.optional ? '?' : ''} ${variable}`,
      )
      .join(', ')
    const checks = event.fields
      .flatMap(({ variable, field }) => {
        const condition = nativeCheck('dart', field, variable)

        if (!condition) {
          return []
        }

        return `    if (${field.optional ? `${variable} != null && ` : ''}!(${condition})) {
      throw ArgumentError('Invalid event properties');
    }`
      })
      .join('\n')
    const values = event.fields
      .map(
        ({ key, variable, field }) =>
          `      ${field.optional ? `if (${variable} != null) ` : ''}${literal(key, 'dart')}: ${wireValue('dart', field, variable)},`,
      )
      .join('\n')

    return `  static EncodedEvent ${event.method}(EventIdentity _identity${parameters ? `, {${parameters}}` : ''}) {
${checks}
    return EncodedEvent._create(${literal(channel.name, 'dart')}, ${literal(event.name, 'dart')}, _identity, {
${values}
    }, ${channel.version});
  }`
  })

  return `${enums.join('\n\n')}\nabstract final class ${channel.type} {\n${methods.join('\n\n')}\n}\n`
}

function lowerFirst(value: string): string {
  return value.charAt(0).toLowerCase() + value.slice(1)
}

function snake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
}

function goLiteral(value: string): string {
  return (
    '"' +
    Array.from(value, (character) => {
      const code = character.codePointAt(0)!
      if (character === '"' || character === '\\') {
        return '\\' + character
      }
      if (character === '\n') {
        return '\\n'
      }
      if (character === '\r') {
        return '\\r'
      }
      if (character === '\t') {
        return '\\t'
      }
      if (code < 32 || code > 126) {
        return code <= 0xffff
          ? `\\u${code.toString(16).padStart(4, '0')}`
          : `\\U${code.toString(16).padStart(8, '0')}`
      }

      return character
    }).join('') +
    '"'
  )
}

function goType(field: Field, enumType: string): string {
  if (field.kind === 'array') {
    return `[]${goType(field.item!, enumType)}`
  }

  switch (field.kind) {
    case 'boolean':
      return 'bool'
    case 'int':
      return 'int64'
    case 'token':
      return 'string'
    case 'enum':
      return enumType
    default:
      throw new Error('Unsupported Go field')
  }
}

function goScalarCheck(field: Field, expr: string): string {
  switch (field.kind) {
    case 'int':
      return `${expr} < ${intMin(field)} || ${expr} > ${intMax(field)}`
    case 'token':
      return `!token(${expr}, ${goLiteral(field.pattern!)}, ${tokenMax(field)})`
    case 'enum':
      return `!${expr}.valid()`
    default:
      return ''
  }
}

function renderGo(channel: Model): string {
  const enumName = (type: string) => channel.type + type
  const enums = channel.events
    .flatMap((event) => event.fields)
    .filter((item) => scalar(item.field).kind === 'enum')
    .map(({ type, field }) => {
      const name = enumName(type)
      const prefix = channel.type + type.slice(0, -5)
      const items = variants(field).map((variant) => ({
        constName: prefix + upperFirst(variant.name),
        value: variant.value,
      }))
      const consts = items
        .map((item) => `\t${item.constName} ${name} = ${goLiteral(item.value)}`)
        .join('\n')
      const cases = items.map((item) => item.constName).join(', ')

      return `type ${name} string

const (
${consts}
)

func (v ${name}) valid() bool {
\tswitch v {
\tcase ${cases}:
\t\treturn true
\tdefault:
\t\treturn false
\t}
}`
    })

  const nsType = lowerFirst(channel.type)
  const structs: string[] = []
  const methods: string[] = []
  const goFieldName = (key: string) => {
    const candidate = upperFirst(camel(key))

    return /^[A-Z]/.test(candidate) ? candidate : `Field${candidate}`
  }
  assertUnique(
    channel.events.map((event) => upperFirst(event.method)),
    'Go event',
  )

  for (const event of channel.events) {
    const propsType = channel.type + upperFirst(event.method) + 'Properties'
    const fieldNames = event.fields.map(({ key }) => goFieldName(key))
    assertUnique(fieldNames, 'Go field')

    const structFields = event.fields
      .map(({ field, type }, index) => {
        const base = goType(field, enumName(type))

        return `\t${fieldNames[index]} ${field.optional ? '*' + base : base}`
      })
      .join('\n')
    structs.push(`type ${propsType} struct {\n${structFields}\n}`)

    const bodyLines = event.fields
      .map(({ key, field, type }, index) => {
        const propRef = `props.${fieldNames[index]}`
        const indent = field.optional ? '\t\t' : '\t'
        const valVar = field.optional ? 'v' : propRef
        const lines: string[] = []
        if (field.optional) {
          lines.push(`\tif ${propRef} != nil {`)
          lines.push(`\t\tv := *${propRef}`)
        }
        if (field.kind === 'array') {
          const elemType = goType(field.item!, enumName(type))
          const elemCheck = goScalarCheck(field.item!, 'item')
          const innerIndent = field.optional ? '\t\t' : '\t\t'
          if (!field.optional) {
            lines.push('\t{')
          }
          lines.push(`${innerIndent}if len(${valVar}) > ${itemLimit(field)} {`)
          lines.push(`${innerIndent}\treturn Event{}, ErrInvalidProperties`)
          lines.push(`${innerIndent}}`)
          lines.push(`${innerIndent}items := make([]${elemType}, len(${valVar}))`)
          lines.push(`${innerIndent}for i, item := range ${valVar} {`)
          if (elemCheck) {
            lines.push(`${innerIndent}\tif ${elemCheck} {`)
            lines.push(`${innerIndent}\t\treturn Event{}, ErrInvalidProperties`)
            lines.push(`${innerIndent}\t}`)
          }
          lines.push(`${innerIndent}\titems[i] = item`)
          lines.push(`${innerIndent}}`)
          lines.push(`${innerIndent}values[${goLiteral(key)}] = items`)
          if (!field.optional) {
            lines.push('\t}')
          }
        } else {
          const check = goScalarCheck(field, valVar)
          if (check) {
            lines.push(`${indent}if ${check} {`)
            lines.push(`${indent}\treturn Event{}, ErrInvalidProperties`)
            lines.push(`${indent}}`)
          }
          lines.push(`${indent}values[${goLiteral(key)}] = ${valVar}`)
        }
        if (field.optional) {
          lines.push('\t}')
        }

        return lines.join('\n')
      })
      .join('\n')

    methods.push(`func (${nsType}) ${upperFirst(event.method)}(id Identity, props ${propsType}) (Event, error) {
\tvalues := map[string]any{}
${bodyLines}
\treturn encode(id, ${goLiteral(channel.name)}, ${goLiteral(event.name)}, ${channel.version}, values)
}`)
  }

  return [
    ...enums,
    ...structs,
    `type ${nsType} struct{}\n\nvar ${channel.type} = ${nsType}{}`,
    ...methods,
  ].join('\n\n') + '\n'
}

const rustHardKeywords = new Set(['self', 'Self', 'super', 'crate'])
const rustKeywords = new Set(
  'as async await break const continue dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return static struct trait true type unsafe use where while abstract become box do final macro override priv try typeof unsized virtual yield'.split(
    ' ',
  ),
)

function rustIdent(name: string): string {
  const value = snake(name)
  if (rustHardKeywords.has(value) || !/^[a-z_]/.test(value) || /^_+$/.test(value)) {
    return `field_${value}`
  }

  return rustKeywords.has(value) ? `r#${value}` : value
}

function rustType(field: Field, enumType: string): string {
  if (field.kind === 'array') {
    return `Vec<${rustType(field.item!, enumType)}>`
  }

  switch (field.kind) {
    case 'boolean':
      return 'bool'
    case 'int':
      return 'i64'
    case 'token':
      return 'String'
    case 'enum':
      return enumType
    default:
      throw new Error('Unsupported Rust field')
  }
}

function rustScalarCheck(field: Field, expr: string): string {
  switch (field.kind) {
    case 'int':
      return `!(${intMin(field)}..=${intMax(field)}).contains(${expr})`
    case 'token':
      return `!super::token(${expr}, ${literal(field.pattern!, 'swift')}, ${tokenMax(field)})`
    default:
      return ''
  }
}

function renderRust(channel: Model): string {
  const enums = channel.events
    .flatMap((event) => event.fields)
    .filter((item) => scalar(item.field).kind === 'enum')
    .map(({ type, field }) => {
      const items = variants(field)
        .map(
          ({ name, value }) =>
            `        #[serde(rename = ${literal(value, 'swift')})]\n        ${upperFirst(name)},`,
        )
        .join('\n')

      return `    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]\n    pub enum ${type} {\n${items}\n    }`
    })

  const structs: string[] = []
  const functions: string[] = []
  assertUnique(
    channel.events.map((event) => upperFirst(event.method)),
    'Rust properties type',
  )
  assertUnique(
    channel.events.map((event) => rustIdent(event.method)),
    'Rust event',
  )

  for (const event of channel.events) {
    const propsType = upperFirst(event.method) + 'Properties'
    const fieldNames = event.fields.map(({ key }) => rustIdent(key))
    assertUnique(fieldNames, 'Rust field')

    const structFields = event.fields
      .map(({ key, field, type }, index) => {
        const base = rustType(field, type)
        const attrs = field.optional
          ? `#[serde(rename = ${literal(key, 'swift')}, skip_serializing_if = "Option::is_none")]`
          : `#[serde(rename = ${literal(key, 'swift')})]`

        return `        ${attrs}\n        pub ${fieldNames[index]}: ${field.optional ? `Option<${base}>` : base},`
      })
      .join('\n')
    structs.push(`    #[derive(Clone, Debug, Serialize)]\n    pub struct ${propsType} {\n${structFields}\n    }`)

    const checks = event.fields
      .flatMap(({ field }, index) => {
        const fieldRef = `properties.${fieldNames[index]}`
        const indent = field.optional ? '            ' : '        '
        const valRef = field.optional ? 'value' : fieldRef
        const lines: string[] = []

        if (field.kind === 'array') {
          lines.push(`${indent}if ${valRef}.len() > ${itemLimit(field)} {`)
          lines.push(`${indent}    return Err(Error::InvalidProperties);`)
          lines.push(`${indent}}`)
          const itemCheck = rustScalarCheck(field.item!, 'item')
          if (itemCheck) {
            const iterRef = field.optional ? valRef : `&${valRef}`
            lines.push(`${indent}for item in ${iterRef} {`)
            lines.push(`${indent}    if ${itemCheck} {`)
            lines.push(`${indent}        return Err(Error::InvalidProperties);`)
            lines.push(`${indent}    }`)
            lines.push(`${indent}}`)
          }
        } else {
          const scalarExpr = field.optional ? valRef : `&${valRef}`
          const check = rustScalarCheck(field, scalarExpr)
          if (check) {
            lines.push(`${indent}if ${check} {`)
            lines.push(`${indent}    return Err(Error::InvalidProperties);`)
            lines.push(`${indent}}`)
          }
        }

        if (!lines.length) {
          return []
        }
        if (field.optional) {
          return [`        if let Some(ref value) = ${fieldRef} {\n${lines.join('\n')}\n        }`]
        }

        return [lines.join('\n')]
      })
      .join('\n')

    functions.push(`    pub fn ${rustIdent(event.method)}(identity: &Identity, properties: ${propsType}) -> Result<Event, Error> {
${checks ? checks + '\n' : ''}        super::encode(identity, ${literal(channel.name, 'swift')}, ${literal(event.name, 'swift')}, ${channel.version}, &properties)
    }`)
  }

  return `pub mod ${rustIdent(channel.type)} {\n    use super::*;\n\n${[...enums, ...structs, ...functions].join('\n\n')}\n}\n`
}

function fieldSchema(field: Field): object {
  switch (field.kind) {
    case 'array':
      return { type: 'array', maxItems: itemLimit(field), items: fieldSchema(field.item!) }
    case 'enum':
      return { type: 'string', enum: field.values }
    case 'token':
      return {
        type: 'string',
        pattern: `^(?:${field.pattern})(?![\\s\\S])`,
        minLength: 1,
        maxLength: tokenMax(field),
      }
    case 'int':
      return { type: 'integer', minimum: intMin(field), maximum: intMax(field) }
    default:
      return { type: 'boolean' }
  }
}

function portableField(field: Field): Field {
  return {
    kind: field.kind,
    ...(field.unit ? { unit: field.unit } : {}),
    ...(field.optional ? { optional: true } : {}),
    ...(field.kind === 'int' ? { min: intMin(field), max: intMax(field) } : {}),
    ...(field.kind === 'token' ? { pattern: field.pattern, max: tokenMax(field) } : {}),
    ...(field.kind === 'enum' ? { values: field.values } : {}),
    ...(field.kind === 'array' && field.item ? {
      maxItems: itemLimit(field), item: portableField(field.item),
    } : {}),
  }
}

function renderSchema(channel: Model) {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: channel.name,
    oneOf: channel.events.map((event) => ({
      type: 'object',
      additionalProperties: false,
      required: ['id', 'occurredAt', 'event', 'properties', 'version'],
      properties: {
        id: { type: 'string', pattern: idPattern },
        occurredAt: { type: 'string', format: 'date-time', pattern: utcPattern },
        event: { const: event.name },
        version: { const: channel.version },
        properties: {
          type: 'object',
          additionalProperties: false,
          required: event.fields.filter((item) => !item.field.optional).map((item) => item.key),
          properties: Object.fromEntries(
            event.fields.map((item) => [item.key, fieldSchema(item.field)]),
          ),
        },
      },
    })),
  }
}

async function checkOutputPath(path: string, directory: boolean) {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
  })
  if (entry && !(directory ? entry.isDirectory() : entry.isFile() && entry.nlink === 1)) {
    throw new Error(`Unsafe client output path: ${path}`)
  }
}

/** Generates client packages, JSON Schemas, and custom files into `options.outDir`. */
export async function generateClients(
  descriptions: readonly ChannelDescription[],
  options: { outDir: string; target?: string; generator?: ClientGenerator },
): Promise<{ wireVersion: number; files: string[] }> {
  const requested = options.target ?? 'all'
  const selected = aliases.get(requested) ?? requested
  const customOnly = selected === 'custom'
  if (customOnly && !options.generator) {
    throw new Error('Custom client target requires a generator')
  }
  if (!customOnly && selected !== 'all' && !targets.some((target) => target === selected)) {
    throw new Error('Unknown client target')
  }
  const channels = customOnly ? [] : models(descriptions)
  const outputs = new Map<string, string>()
  const paths = new Map<string, { path: string; directory: boolean }>()

  function output(path: string, source: string) {
    const segments = path.split('/')
    let prefix = ''

    for (const [index, segment] of segments.entries()) {
      if (
        !segment ||
        /[^A-Za-z0-9._-]/.test(segment) ||
        segment.endsWith('.') ||
        /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment)
      ) {
        throw new Error(`Unsafe client output path: ${path}`)
      }
      prefix += (prefix ? '/' : '') + segment
      const key = prefix.toLowerCase()
      const directory = index < segments.length - 1
      const existing = paths.get(key)
      if (existing && (!directory || !existing.directory || existing.path !== prefix)) {
        throw new Error(`Client output paths collide: ${existing.path} and ${path}`)
      }
      paths.set(key, { path: prefix, directory })
    }

    if (typeof source !== 'string') {
      throw new Error(`Expected client output source text: ${path}`)
    }
    outputs.set(path, source)
  }

  function json(path: string, value: unknown) {
    output(path, JSON.stringify(value, null, 2) + '\n')
  }

  if (customOnly) {
    if (!descriptions.length) {
      throw new Error('Expected at least one channel')
    }
    assertUnique(descriptions.map((channel) => channel.name), 'channel')
    if (descriptions.some((channel) => !Object.keys(channel.events).length)) {
      throw new Error('Expected a channel with at least one event')
    }
  }

  json('contract.json', {
    formatVersion: 1,
    wireVersion,
    channels: descriptions.map((channel) => ({
      name: channel.name,
      version: channelVersion(channel),
      events: Object.fromEntries(
        Object.entries(channel.events).map(([event, shape]) => [
          event,
          Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, portableField(field)])),
        ]),
      ),
    })),
  })

  if (selected === 'all' || selected === 'typescript') {
    output('typescript/client.ts', [typescriptRuntime, ...channels.map(renderTS)].join('\n'))
    json('typescript/package.json', {
      name: 'floven-events',
      version: sdkVersion,
      private: true,
      type: 'module',
      exports: './client.ts',
      sideEffects: false,
    })
  }
  if (selected === 'all' || selected === 'swift') {
    output('swift/Package.swift', swiftPackage)
    output(
      'swift/Sources/FlovenEvents/Client.swift',
      [swiftRuntime, ...channels.map(renderSwift)].join('\n'),
    )
  }
  if (selected === 'all' || selected === 'kotlin') {
    output('kotlin/settings.gradle.kts', kotlinSettings + '\n')
    output('kotlin/build.gradle.kts', kotlinPackage)
    output('kotlin/src/jvmMain/kotlin/floven/events/FileEventQueue.kt', kotlinFileQueue)
    output(
      'kotlin/src/commonMain/kotlin/floven/events/Client.kt',
      [kotlinRuntime, ...channels.map(renderKotlin)].join('\n'),
    )
  }
  if (selected === 'all' || selected === 'dart') {
    output('dart/pubspec.yaml', dartPackage)
    output('dart/lib/disk_queue.dart', dartDiskQueue)
    output('dart/lib/floven_events.dart', [dartRuntime, ...channels.map(renderDart)].join('\n'))
  }
  if (selected === 'all' || selected === 'go') {
    output('go/go.mod', goModule)
    output('go/client.go', [goRuntime, ...channels.map(renderGo)].join('\n'))
  }
  if (selected === 'all' || selected === 'rust') {
    assertUnique(
      channels.map((channel) => rustIdent(channel.type)),
      'Rust channel module',
    )
    output('rust/Cargo.toml', rustCargoToml)
    output('rust/src/lib.rs', [rustRuntime, ...channels.map(renderRust)].join('\n'))
  }
  if (selected === 'all' || selected === 'json-schema') {
    for (const channel of channels) {
      json(`json-schema/${channel.name}.schema.json`, renderSchema(channel))
    }
  }

  if (options.generator) {
    for (const { path, source } of await options.generator(descriptions)) {
      output(path, source)
    }
  }

  const root = resolve(options.outDir)
  await checkOutputPath(root, true)

  for (const { path, directory } of paths.values()) {
    await checkOutputPath(join(root, path), directory)
  }

  for (const [relativePath, source] of outputs) {
    const path = join(root, relativePath)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, source, {
      flag: (constants.O_NOFOLLOW ?? 0) | constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
    })
  }

  return { wireVersion, files: [...outputs.keys()] }
}
