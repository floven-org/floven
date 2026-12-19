import React from 'react'
import { AppRegistry, Platform, Text } from 'react-native'
import { EventClient, SearchEvents } from './typescript/client'
import { current, previous, arrays } from './vectors.json'

function check(value, label) {
  if (!value) throw Error(label)
}

function canonical(v) {
  return JSON.stringify(v, (k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((key) => [key, x[key]]),
        )
      : x,
  )
}

async function run() {
  check(global.HermesInternal && Platform.OS === 'android', 'no Hermes')
  const engine = global.HermesInternal.getRuntimeProperties()
  console.log(
    'FlovenSmoke Hermes ' +
      JSON.stringify(engine) +
      ' RN ' +
      JSON.stringify(Platform.constants.reactNativeVersion),
  )
  const { id, occurredAt } = current
  const event = SearchEvents.completed({ id, occurredAt }, current.properties)
  check(canonical(JSON.parse(event.body)) === canonical(current), 'current')
  check(
    canonical(
      JSON.parse(
        SearchEvents.indexed({ id, occurredAt }, arrays.properties).body,
      ),
    ) === canonical(arrays),
    'arrays',
  )
  for (const props of [{ count: 11 }, { bucket: 'A' }, { source: 'other' }]) {
    let rejected = false
    try {
      SearchEvents.completed(
        { id, occurredAt },
        { ...current.properties, ...props },
      )
    } catch {
      rejected = true
    }
    check(rejected, 'accepted invalid ' + JSON.stringify(props))
  }
  const old = JSON.stringify(previous, null, 2)
  const sent = []
  let saved = [{ channel: 'search', body: old, queuedAt: 1000 }]
  const client = new EventClient({
    now: () => 1001,
    queue: {
      load: async () => saved,
      save: async (items) => {
        saved = items
      },
    },
    send: async (channel, body) => {
      check(channel === 'search', 'channel')
      sent.push(body)
      return 'accepted'
    },
  })
  check((await client.track(event)) === 'queued', 'track')
  check((await client.flush()) === 2, 'flush')
  check(
    sent.length === 2 && sent[0] === old && sent[1] === event.body,
    'replay',
  )
  check((await client.track(event)) === 'queued' && saved.length === 1, 'queue')
  await client.setConsent(false)
  check(
    saved.length === 0 &&
      (await client.track(event)) === 'denied' &&
      (await client.flush()) === 0 &&
      sent.length === 2,
    'consent',
  )
  return 'FlovenSmoke RN Hermes PASS'
}

function Probe() {
  const [msg, set] = React.useState('running')
  React.useEffect(() => {
    run().then(
      (x) => {
        console.log(x)
        set(x)
      },
      (e) => {
        console.error('FlovenSmoke FAIL ' + e + ' ' + e.stack)
        set(String(e))
      },
    )
  }, [])
  return React.createElement(Text, null, msg)
}

AppRegistry.registerComponent('FlovenProbe', () => Probe)
