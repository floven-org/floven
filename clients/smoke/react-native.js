import React from 'react'
import { AppRegistry, AppState, Platform, Text } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createAsyncStorageTrackingStore } from '@floven/sdk/tracking/async-storage'
import { createEventQueue } from '@floven/sdk/tracking/event-queue'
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
  const queue = createEventQueue(createAsyncStorageTrackingStore('android-smoke', AsyncStorage))
  const phaseKey = 'floven-smoke-next-phase'
  const phase = await AsyncStorage.getItem(phaseKey)
  const indexed = SearchEvents.indexed({ id, occurredAt }, arrays.properties)
  const expected = [old, event.body, indexed.body]
  let time = 1000
  const sent = []
  const rejects = []
  const expired = []
  let respond = () => 'accepted'
  const client = new EventClient({
    now: () => time,
    queue,
    maxItems: 3,
    retry: { random: () => 0 },
    onRejected: (x) => rejects.push(x),
    onExpired: (n) => expired.push(n),
    send: async (channel, body) => {
      check(channel === 'search', 'channel')
      sent.push(body)
      return respond(body)
    },
  })
  if (!phase) {
    await queue.save([{ channel: 'search', body: old, queuedAt: time }])
    check((await client.track(event)) === 'queued', 'track')
    check((await client.track(indexed)) === 'queued', 'track indexed')
    check((await client.track(event)) === 'full', 'full')
    check(sent.length === 0, 'offline')
    await AsyncStorage.setItem(phaseKey, 'replay')
    return 'FlovenSmoke RN Hermes SEEDED'
  }
  if (phase === 'consent') {
    check((await client.track(event)) === 'denied' && (await client.flush()) === 0, 'durable deny')
    check(sent.length === 0 && (await queue.load()).length === 1, 'failed purge preserved')
    await client.setConsent(true)
    check((await queue.load()).length === 0, 'grant purged stale bytes')
    check((await client.track(event)) === 'queued', 'regrant')
    await client.setConsent(false)
    check((await queue.load()).length === 0 && sent.length === 0, 'successful revoke')
    return 'FlovenSmoke RN Hermes PASS'
  }

  check(phase === 'replay', 'phase')
  const queued = await queue.load()
  check(queued.length === 3 && queued.every((item, i) => item.body === expected[i] && item.queuedAt === time), 'restart bytes')
  const failedSave = createEventQueue(createAsyncStorageTrackingStore('android-smoke', {
    getItem: (key) => AsyncStorage.getItem(key),
    setItem: (key, value) => key.endsWith(':items')
      ? Promise.reject(Error('forced write failure'))
      : AsyncStorage.setItem(key, value),
    removeItem: (key) => AsyncStorage.removeItem(key),
  }))
  await failedSave.save(queued.slice(1)).then(
    () => check(false, 'false save acknowledgement'),
    () => {},
  )
  check((await queue.load()).every((item, i) => item.body === expected[i]), 'write failure retained')

  let releaseSend
  const hold = new Promise((resolve) => { releaseSend = resolve })
  let entered
  const sending = new Promise((resolve) => { entered = resolve })
  respond = () => { entered(); return hold }
  const firstFlush = client.flush()
  await sending
  let sawBackground = false
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      listener.remove()
      reject(Error('AppState timeout'))
    }, 90000)
    const listener = AppState.addEventListener('change', async (state) => {
      if (state === 'background') {
        sawBackground = true
        console.log('FlovenSmoke RN Hermes BACKGROUND')
      }
      if (sawBackground && state === 'active') {
        listener.remove()
        clearTimeout(timer)
        try {
          check((await client.flush()) === 0 && sent.length === 1, 'concurrent AppState flush')
          resolve()
        } catch (error) { reject(error) }
      }
    })
    console.log('FlovenSmoke RN Hermes IN_FLIGHT')
  })
  releaseSend({ decision: 'retry', status: 429, retryAfter: '9' })
  check((await firstFlush) === 0, '429')
  time = 9999
  check((await client.flush()) === 0 && sent.length === 1, 'Retry-After floor')
  time++
  respond = () => ({ decision: 'retry', status: 503 })
  check((await client.flush()) === 0 && sent.length === 2, '503')
  time = 14999
  check((await client.flush()) === 0 && sent.length === 2, 'backoff')
  time++
  respond = () => 'accepted'
  check((await client.flush()) === 3, 'successful retry')
  check(JSON.stringify(sent) === JSON.stringify([old, old, ...expected]), 'FIFO and unchanged replay')
  check((await queue.load()).length === 0, 'flush cleared')

  const beforeLoss = sent.length
  check((await client.track(event)) === 'queued', 'pre-loss track')
  respond = () => { throw Error('response lost') }
  check((await client.flush()) === 0 && (await queue.load()).length === 1, 'lost response retained')
  time += 2500
  respond = () => 'accepted'
  check((await client.flush()) === 1, 'lost response replayed')
  check(sent.slice(beforeLoss).every((body) => body === event.body), 'replayed identity and bytes')

  for (const queuedEvent of [event, indexed, event]) check((await client.track(queuedEvent)) === 'queued', 'mixed track')
  respond = (body) => body === indexed.body ? { decision: 'rejected', status: 422 } : 'accepted'
  check((await client.flush()) === 2 && rejects.length === 1 && rejects[0].status === 422, '422 signal')
  for (const queuedEvent of [event, indexed, event]) check((await client.track(queuedEvent)) === 'queued', 'expiry track')
  time += 86400000
  check((await client.flush()) === 0 && expired.length === 1 && expired[0] === 3, 'expiry')

  check((await client.track(event)) === 'queued', 'pre-revoke track')
  const failedPurge = new EventClient({
    queue: createEventQueue(createAsyncStorageTrackingStore('android-smoke', {
      getItem: (key) => AsyncStorage.getItem(key),
      setItem: (key, value) => AsyncStorage.setItem(key, value),
      removeItem: () => Promise.reject(Error('forced erase failure')),
    })),
    send: () => check(false, 'revoked transport'),
  })
  await failedPurge.setConsent(false).then(
    () => check(false, 'purge should fail'),
    () => {},
  )
  check((await failedPurge.track(event)) === 'denied', 'same process denied')
  await AsyncStorage.setItem(phaseKey, 'consent')
  return 'FlovenSmoke RN Hermes REVOKED'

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
