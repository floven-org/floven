import { expect, test } from 'bun:test'
import { defineChannel, prop } from '../src/channel.js'
import type { WireEvent } from '../src/model.js'
import { createLocalStorageTrackingStore, createTracking } from '../src/tracking/index.js'
import type { TrackingOptions } from '../src/tracking/index.js'

const channel = defineChannel('collection', {
  retention: '30d',
  events: {
    viewed: { block: prop.enum(['first', 'second']), ms: prop.int({ min: -1000000, max: 1000000 }) },
    measured: { value: prop.int({ min: -1000000, max: 1000000 }) },
    pressed: {},
    failure: { name: prop.enum(['TypeError', 'Unknown']) },
  },
})

class TestEventTarget extends EventTarget {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()

  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean) {
    super.addEventListener(type, listener, options)
    if (listener) {
      const listeners = this.listeners.get(type) ?? new Set()
      listeners.add(listener)
      this.listeners.set(type, listeners)
    }
  }

  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: EventListenerOptions | boolean) {
    super.removeEventListener(type, listener, options)
    if (listener) {
      this.listeners.get(type)?.delete(listener)
    }
  }
}

function fixtures() {
  let now = 0
  const timers = new Map<() => void, number>()
  const win = new TestEventTarget()
  const doc = Object.assign(new TestEventTarget(), {
    visibilityState: 'visible',
    defaultView: win,
  })
  const observers: {
    disconnect: () => void
    observe: (element: Element) => void
    takeRecords: () => IntersectionObserverEntry[]
    deliver: (...ratios: number[]) => void
    queue: (ratio: number) => void
    connected: boolean
  }[] = []
  const mutations = new Map<() => void, Node>()
  const sent: WireEvent[] = []
  const options: TrackingOptions = {
    clock: () => now,
    document: doc as unknown as Document,
    window: win as unknown as Window,
    schedule(callback, delay) {
      timers.set(callback, now + delay)

      return () => {
        timers.delete(callback)
      }
    },
    intersectionObserver(callback) {
      let target: Element
      const entries: IntersectionObserverEntry[] = []
      const entry = (ratio: number) => ({
        target, intersectionRatio: ratio, isIntersecting: ratio !== 0, time: now,
      }) as IntersectionObserverEntry
      const observer = {
        connected: false,
        observe(element: Element) {
          target = element
          observer.connected = true
        },
        disconnect() {
          observer.connected = false
        },
        takeRecords: () => entries.splice(0),
        deliver: (...ratios: number[]) => callback(ratios.map(entry), observer as unknown as IntersectionObserver),
        queue: (ratio: number) => entries.push(entry(ratio)),
      }
      observers.push(observer)

      return observer
    },
    mutationObserver(callback) {
      const mutate = () => callback([{ removedNodes: [{}] } as unknown as MutationRecord], {} as MutationObserver)

      return {
        observe: root => mutations.set(mutate, root),
        disconnect: () => mutations.delete(mutate),
      }
    },
  }
  const trackerOptions = {
    id: () => 'event_id',
    transport: async (value: WireEvent) => {
      sent.push(value)
    },
  }

  return {
    tracker: createTracking(channel, trackerOptions, options),
    build: (overrides: TrackingOptions = {}, transport = trackerOptions.transport) =>
      createTracking(channel, { ...trackerOptions, transport }, { ...options, ...overrides }),
    sent,
    win,
    doc,
    observers,
    mutations,
    timers,
    element() {
      return {
        isConnected: true,
        ownerDocument: doc,
        getRootNode: () => doc,
      } as unknown as Element & { isConnected: boolean }
    },
    time(value: number) {
      now = value
    },
    advance(value: number) {
      now = value

      for (const [task, at] of timers) {
        if (at <= now) {
          timers.delete(task)
          task()
        }
      }
    },
    visibility(value: 'hidden' | 'visible') {
      doc.visibilityState = value
      doc.dispatchEvent(new Event('visibilitychange'))
    },
  }
}

test('overlapping blocks and reentries retain independent durations and props across page lifecycle', async () => {
  const f = fixtures()
  const first = f.element()
  const second = f.element()
  const one = f.tracker.visibility(first, ({ durationMs }) => ({
    event: 'viewed', properties: { block: 'first', ms: durationMs },
  }), { ratio: 0.6, minDurationMs: 15 })
  f.tracker.visibility(second, ({ durationMs }) => ({
    event: 'viewed', properties: { block: 'second', ms: durationMs },
  }), { minDurationMs: 15 })
  const [a, b] = f.observers
  a!.deliver(0.9)
  f.time(10)
  b!.deliver(0.5)
  f.time(20)
  a!.deliver(0.4)
  f.time(30)
  a!.deliver(0.8)
  f.time(40)
  f.visibility('hidden')
  f.win.dispatchEvent(new Event('pagehide'))
  f.time(100)
  f.visibility('visible')
  expect(f.observers).toHaveLength(2)
  a!.deliver(0.9)
  b!.deliver(0.9)
  f.win.dispatchEvent(new Event('pageshow'))
  expect(f.observers).toHaveLength(4)
  f.observers[2]!.deliver(0.9)
  f.observers[3]!.deliver(0.9)
  f.time(115)
  one.stop()
  one.stop()
  f.time(120)
  second.isConnected = false

  for (const mutate of f.mutations.keys()) {
    mutate()
  }

  await f.tracker.dispose()
  expect(f.sent.map(event => event.properties)).toEqual([
    { block: 'first', ms: 20 },
    { block: 'second', ms: 30 },
    { block: 'first', ms: 15 },
    { block: 'second', ms: 20 },
  ])
  expect(f.observers.every(observer => !observer.connected)).toBe(true)
  expect(f.mutations.size).toBe(0)
})

test('simultaneous visibility blocks share page and detach subscriptions and release the last one', async () => {
  const f = fixtures()
  const elements = Array.from({ length: 48 }, f.element)
  const handles = elements.map(element => f.tracker.visibility(element, ({ durationMs }) => ({
    event: 'measured', properties: { value: durationMs },
  })))
  const listeners = () => [
    f.doc.listeners.get('visibilitychange')?.size,
    f.win.listeners.get('pagehide')?.size,
    f.win.listeners.get('pageshow')?.size,
  ]
  expect(listeners()).toEqual([1, 1, 1])
  expect(f.mutations.size).toBe(1)

  for (const observer of f.observers) {
    observer.deliver(1)
  }

  f.time(25)
  handles[0]!.stop()
  elements[1]!.isConnected = false

  for (const mutate of f.mutations.keys()) {
    mutate()
  }

  expect(listeners()).toEqual([1, 1, 1])
  expect(f.mutations.size).toBe(1)
  f.time(50)
  f.win.dispatchEvent(new Event('pagehide'))
  f.time(100)
  f.win.dispatchEvent(new Event('pageshow'))
  expect(f.observers).toHaveLength(48 + 46)

  for (const handle of handles) {
    handle.stop()
  }

  expect(listeners()).toEqual([0, 0, 0])
  expect(f.mutations.size).toBe(0)
  expect(f.observers.every(observer => !observer.connected)).toBe(true)
  f.tracker.visibility(f.element(), () => undefined)
  expect(listeners()).toEqual([1, 1, 1])
  expect(f.mutations.size).toBe(1)
  await f.tracker.dispose()
  expect(listeners()).toEqual([0, 0, 0])
  expect(f.mutations.size).toBe(0)
  expect(f.sent.map(event => event.properties)).toEqual([
    { value: 25 }, { value: 25 }, ...Array.from({ length: 46 }, () => ({ value: 50 })),
  ])
})

test('documents with different windows maintain separate visibility lifecycles', async () => {
  const first = fixtures()
  const second = fixtures()
  const tracker = first.build({ document: undefined, window: undefined })
  const map = ({ durationMs }: { durationMs: number }) => ({
    event: 'measured' as const, properties: { value: durationMs },
  })
  tracker.visibility(first.element(), map)
  tracker.visibility(second.element(), map)
  expect(first.mutations.size).toBe(2)
  first.observers[0]!.deliver(1)
  first.observers[1]!.deliver(1)
  first.time(20)
  first.win.dispatchEvent(new Event('pagehide'))
  expect(first.observers[0]!.connected).toBe(false)
  expect(first.observers[1]!.connected).toBe(true)
  first.time(50)
  await tracker.dispose()
  expect(first.sent.map(event => event.properties)).toEqual([{ value: 20 }, { value: 50 }])
  expect(first.mutations.size).toBe(0)
})

test('shadow root removal subscriptions are released independently of the document subscription', async () => {
  const f = fixtures()
  const outerHost = f.element()
  const innerHost = f.element()
  const inside = f.element()
  const outerRoot = { host: outerHost } as unknown as Node
  const innerRoot = { host: innerHost } as unknown as Node
  inside.getRootNode = () => innerRoot
  innerHost.getRootNode = () => outerRoot
  const map = ({ durationMs }: { durationMs: number }) => ({
    event: 'measured' as const, properties: { value: durationMs },
  })
  f.tracker.visibility(f.element(), map)
  f.tracker.visibility(inside, map)
  expect([...f.mutations.values()]).toEqual([f.doc as unknown as Node, innerRoot, outerRoot])
  f.observers[1]!.deliver(1)
  f.time(25)
  inside.isConnected = false
  const outerMutation = [...f.mutations.entries()].find(([, root]) => root === outerRoot)?.[0]
  outerMutation?.()
  expect([...f.mutations.values()]).toEqual([f.doc as unknown as Node])
  expect(f.observers[1]!.connected).toBe(false)
  await f.tracker.dispose()
  expect(f.sent.map(event => event.properties)).toEqual([{ value: 25 }])
})

test('impression requires one continuous visible span and emits once as soon as it qualifies', async () => {
  const f = fixtures()
  f.tracker.impression(f.element(), ({ durationMs }) => ({
    event: 'measured', properties: { value: durationMs },
  }), { minDurationMs: 25 })

  f.observers[0]!.deliver(1)
  f.time(20)
  f.observers[0]!.queue(0)
  f.advance(25)
  expect(f.timers.size).toBe(0)
  f.time(30)
  f.observers[0]!.deliver(1)
  f.time(50)
  f.visibility('hidden')
  f.advance(75)
  expect(f.sent).toHaveLength(0)
  f.visibility('visible')
  f.observers[1]!.deliver(1)
  f.advance(100)

  await f.tracker.flush()
  expect(f.sent.map(event => event.properties)).toEqual([{ value: 25 }])
  expect(f.timers.size).toBe(0)
  expect(f.mutations.size).toBe(0)
  f.observers[1]!.deliver(1)
  await f.tracker.dispose()
  expect(f.sent).toHaveLength(1)
})

test('dispose drains queued intersections, closes active spans and disconnects observers', async () => {
  const f = fixtures()
  f.tracker.exposure(f.element(), ({ durationMs }) => ({
    event: 'measured', properties: { value: durationMs },
  }))
  f.observers[0]!.deliver(1)
  f.time(20)
  f.observers[0]!.queue(0)
  f.time(100)
  await f.tracker.dispose()
  expect(f.sent.map(event => event.properties)).toEqual([{ value: 20 }])
  expect(f.observers[0]!.connected).toBe(false)
})

test('an impression emits once when multiple qualifying spans are queued during teardown', async () => {
  const f = fixtures()
  f.tracker.impression(f.element(), ({ durationMs }) => ({
    event: 'measured', properties: { value: durationMs },
  }), { minDurationMs: 10 })
  f.observers[0]!.deliver(1)
  f.time(20)
  f.observers[0]!.queue(0)
  f.time(30)
  f.observers[0]!.queue(1)
  f.time(60)
  f.observers[0]!.queue(0)
  await f.tracker.dispose()
  expect(f.sent.map(event => event.properties)).toEqual([{ value: 20 }])
})

test('manual duration adds active intervals and reports once for a started span', async () => {
  const f = fixtures()
  const duration = () => f.tracker.duration(({ durationMs }) => ({
    event: 'measured', properties: { value: durationMs },
  }))
  const span = duration()
  duration().end()
  span.resume()
  span.start()
  f.time(10)
  span.pause()
  span.start()
  f.time(50)
  span.resume()
  f.time(60)
  span.end()
  span.end()
  span.resume()
  await f.tracker.dispose()
  expect(f.sent.map(event => event.properties)).toEqual([{ value: 20 }])
})

test('collectors emit only mapped events, deduplicate milestones and state, and sanitize errors', async () => {
  const f = fixtures()
  const clicks = new EventTarget()
  const click = f.tracker.click(clicks, () => ({ event: 'pressed', properties: {} }))
  const progress = f.tracker.progress([1, 0.5, 0.25, 0.5], ({ milestone }) => ({
    event: 'measured', properties: { value: milestone * 100 },
  }))
  const state = f.tracker.state<number>(({ value }) => ({
    event: 'measured', properties: { value },
  }))
  const gauge = f.tracker.gauge(value => ({ event: 'measured', properties: { value } }))
  const scrolling = Object.assign(new EventTarget(), {
    scrollTop: 0, scrollHeight: 200, clientHeight: 100,
  })
  f.tracker.scroll(scrolling as unknown as Element, [0.5], ({ milestone }) => ({
    event: 'measured', properties: { value: milestone * 10 },
  }))
  clicks.dispatchEvent(new Event('click'))
  click.stop()
  clicks.dispatchEvent(new Event('click'))
  progress.update(0.8)
  progress.update(0.1)
  progress.update(1)
  state.set(3)
  state.set(3)
  state.set(4)
  gauge.record(7)
  scrolling.scrollTop = 80
  scrolling.dispatchEvent(new Event('scroll'))
  const error = new TypeError('private message')
  error.name = 'private name'
  f.tracker.error(error, ({ name }) => ({
    event: 'failure', properties: { name: name === 'TypeError' ? name : 'Unknown' },
  }))
  await f.tracker.dispose()
  scrolling.dispatchEvent(new Event('scroll'))
  expect(f.sent.map(event => [event.event, event.properties])).toEqual([
    ['pressed', {}],
    ['measured', { value: 25 }],
    ['measured', { value: 50 }],
    ['measured', { value: 100 }],
    ['measured', { value: 3 }],
    ['measured', { value: 4 }],
    ['measured', { value: 7 }],
    ['measured', { value: 5 }],
    ['failure', { name: 'TypeError' }],
  ])
})

test('engagement and heartbeats suspend in the background', async () => {
  const f = fixtures()
  const activity = new EventTarget()
  f.tracker.engagement(activity, ({ durationMs }) => ({
    event: 'viewed', properties: { block: 'first', ms: durationMs },
  }), { idleMs: 15 })
  f.tracker.heartbeat(10, ({ durationMs }) => ({
    event: 'viewed', properties: { block: 'second', ms: durationMs },
  }))
  activity.dispatchEvent(new Event('pointerdown'))
  f.advance(10)
  activity.dispatchEvent(new Event('keydown'))
  f.time(15)
  f.visibility('hidden')
  f.advance(50)
  activity.dispatchEvent(new Event('pointerdown'))
  f.visibility('visible')
  f.advance(60)
  activity.dispatchEvent(new Event('pointerdown'))
  f.advance(80)
  await f.tracker.dispose()
  expect(f.timers.size).toBe(0)
  expect(f.sent.map(event => event.properties)).toEqual([
    { block: 'second', ms: 10 },
    { block: 'first', ms: 15 },
    { block: 'second', ms: 10 },
    { block: 'second', ms: 20 },
    { block: 'first', ms: 15 },
  ])
})

test('session emits one start and end and flush settles pending delivery failures', async () => {
  const f = fixtures()
  const errors: unknown[] = []
  const tracker = f.build({ onError: error => errors.push(error) }, async () => {
    throw new Error('offline')
  })
  const span = tracker.session(({ phase, durationMs }) => ({
    event: 'measured', properties: { value: phase === 'start' ? -1 : durationMs },
  }))
  f.time(5)
  span.pause()
  f.time(20)
  span.resume()
  f.time(25)
  expect((await tracker.dispose()).map(result => result.status)).toEqual(['rejected', 'rejected'])
  expect(errors).toHaveLength(2)
  expect(await tracker.flush()).toEqual([])
  expect(() => tracker.duration(() => undefined)).toThrow('tracking_disposed')
  await expect(tracker.track('pressed', {})).rejects.toThrow('tracking_disposed')
})

function verifyTypes(tracker: ReturnType<typeof fixtures>['tracker']) {
  void tracker.track('viewed', { block: 'first', ms: 5 })
  // @ts-expect-error event is outside the channel contract
  void tracker.track('missing', {})
  // @ts-expect-error properties must match the selected event
  void tracker.track('viewed', { value: 5 })
  // @ts-expect-error mappers can emit only events and properties from the channel contract
  tracker.duration(() => ({ event: 'measured', properties: { value: 'text' } }))
}

test('nested scopes infer props and sampling skips the mapper', async () => {
  const f = fixtures()
  const draws = [0.6, 0.2]
  const tracking = f.build({ sampleRate: 0.5, random: () => draws.shift()! })
  const scope = tracking.scope({ block: 'first' as const, group: 'landing' }).scope({ block: 'second' as const })
  const map = scope.map((sample: { durationMs: number }, { block, group }) => {
    expect(group).toBe('landing')

    return { event: 'viewed', properties: { block, ms: sample.durationMs } }
  })
  tracking.visibility(f.element(), map)
  f.observers[0]!.deliver(1)
  f.time(10)
  f.observers[0]!.deliver(0)
  f.observers[0]!.deliver(1)
  f.time(20)
  f.observers[0]!.deliver(0)
  await tracking.dispose()
  expect(f.sent.map(event => event.properties)).toEqual([{ block: 'second', ms: 10 }])
})

test('activity distinguishes idle and visible time for overlapping blocks', async () => {
  const f = fixtures()
  const first = Object.assign(new EventTarget(), f.element())
  const second = Object.assign(new EventTarget(), f.element())
  const results: { activeMs: number; visibleMs: number }[] = []
  const map = ({ activeMs, visibleMs }: { activeMs: number; visibleMs: number }) => {
    results.push({ activeMs, visibleMs })

    return undefined
  }
  f.tracker.activity(first, map, { idleMs: 20 })
  f.tracker.activity(second, map, { idleMs: 20 })
  f.observers[0]!.deliver(1)
  f.observers[1]!.deliver(1)
  f.time(5)
  first.dispatchEvent(new Event('pointerdown'))
  f.time(12)
  second.dispatchEvent(new Event('keydown'))
  f.time(35)
  first.dispatchEvent(new Event('pointerdown'))
  f.time(40)
  f.visibility('hidden')
  expect(results).toEqual([{ activeMs: 25, visibleMs: 40 }, { activeMs: 20, visibleMs: 40 }])
  await f.tracker.dispose()
})

test('heatmap and media samples expose normalized positions and bounded media phases', async () => {
  const f = fixtures()
  const target = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 200 }),
  })
  const points: unknown[] = []
  f.tracker.heatmap(target as unknown as Element, sample => {
    points.push(sample)

    return undefined
  })
  target.dispatchEvent(Object.assign(new Event('pointerup'), { clientX: 35, clientY: 120 }))
  target.dispatchEvent(Object.assign(new Event('pointerup'), { clientX: 0, clientY: 120 }))
  expect(points).toEqual([{ x: 0.25, y: 0.5 }])
  const clip = Object.assign(new EventTarget(), { currentTime: 0, duration: 20, seeking: false })
  const phases: unknown[] = []
  f.tracker.media(clip as unknown as HTMLMediaElement, ({ phase, milestone }) => {
    phases.push(milestone ?? phase)

    return undefined
  }, { milestones: [0.5] })
  clip.dispatchEvent(new Event('play'))
  clip.currentTime = 12
  clip.dispatchEvent(new Event('seeked'))
  clip.dispatchEvent(new Event('timeupdate'))
  clip.dispatchEvent(new Event('timeupdate'))
  clip.dispatchEvent(new Event('pause'))
  clip.dispatchEvent(new Event('emptied'))
  clip.dispatchEvent(new Event('timeupdate'))
  await f.tracker.dispose()
  clip.dispatchEvent(new Event('play'))
  expect(phases).toEqual(['play', 'seek', 0.5, 'pause', 0.5])
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })

  return { promise, resolve }
}

function sharedStorage() {
  const values = new Map<string, string>()
  const locks = new Map<string, Promise<unknown>>()

  return {
    storage: {
      get length() {
        return values.size
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    } satisfies Storage,
    locks: {
      request(name: string, work: () => Promise<unknown>) {
        const completed = (locks.get(name) ?? Promise.resolve()).then(work)
        locks.set(name, completed.catch(() => undefined))

        return completed
      },
    } as Pick<LockManager, 'request'>,
  }
}

test('persistent batching retries stable IDs after reopening and locks the send across clients', async () => {
  const f = fixtures()
  const browser = sharedStorage()
  const store = () => createLocalStorageTrackingStore('channel:/events', browser)
  let queueTime = 0
  let online = false
  let next = 0
  const requests: string[][] = []
  const gate = deferred()
  const started = deferred()
  const sent = deferred()
  const sender = createTracking(channel, { id: () => 'event_' + ++next }, {
    queue: {
      store: store(),
      now: () => queueTime,
      retryMs: 5000,
      online: () => online,
      sendBatch: async () => 'accepted',
    },
  })
  await Promise.all([sender.track('pressed', {}), sender.track('pressed', {})])
  await sender.dispose()
  expect(await store().load()).toHaveLength(2)
  const build = () => f.build({
    queue: {
      store: store(),
      now: () => queueTime,
      retryMs: 5000,
      online: () => online,
      async sendBatch(events) {
        requests.push(events.map(event => event.id))
        if (requests.length === 1) {
          return 'retry'
        }

        started.resolve()
        await gate.promise
        sent.resolve()

        return 'accepted'
      },
    },
  })
  const first = build()
  const second = build()
  online = true
  await first.flush()
  expect(await store().load()).toHaveLength(2)
  f.win.dispatchEvent(new Event('online'))
  f.advance(0)
  await second.flush()
  expect(requests).toHaveLength(1)
  queueTime = 5000
  f.advance(queueTime)
  await started.promise
  const secondDrain = second.flush()
  gate.resolve()
  await sent.promise
  await secondDrain
  expect(requests).toEqual([['event_1', 'event_2'], ['event_1', 'event_2']])
  expect(await store().load()).toHaveLength(0)
  await first.dispose()
  await second.dispose()
})

test('revocation aborts an in-flight batch, clears persisted events and stops old registrations', async () => {
  const f = fixtures()
  const browser = sharedStorage()
  const store = createLocalStorageTrackingStore('consent', browser)
  const started = deferred()
  const tracking = f.build({
    queue: {
      store,
      async sendBatch(_events, signal) {
        const canceled = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        started.resolve()
        await canceled

        return 'retry'
      },
    },
  })
  tracking.visibility(f.element(), () => ({ event: 'pressed', properties: {} }))
  f.observers[0]!.deliver(1)
  await tracking.track('pressed', {})
  const flush = tracking.flush()
  await started.promise
  await tracking.setConsent(false)
  await flush
  expect(f.observers[0]!.connected).toBe(false)
  expect(await store.load()).toEqual([])
  expect(await tracking.track('pressed', {})).toBeUndefined()
  await tracking.setConsent(true)
  expect(await tracking.track('pressed', {})).toBe('queued')
  await tracking.setConsent(false)
  await tracking.dispose()
})
