import type { TrackerOptions } from '../channel.js'
import { createTrackingQueue } from './queue.js'
import type { TrackingQueueOptions } from './queue.js'

export { createLocalStorageTrackingStore } from './queue.js'
export type { TrackingQueueItem, TrackingQueueStore, TrackingQueueOptions, BatchDecision, BatchOutcome, BatchDelivery } from './queue.js'

type EventInput = { event: string; properties: unknown }

type TrackingChannel<Input extends EventInput> = {
  readonly $inferInput: Input
  tracker(options: TrackerOptions): unknown
}

export type Mapper<Sample, Input extends EventInput> = (sample: Sample) => Input | undefined

type TrackArgs<Input extends EventInput> = Input extends EventInput
  ? [event: Input['event'], properties: Input['properties']]
  : never

export interface TrackingScope<Context extends object, Input extends EventInput> {
  readonly props: Readonly<Context>
  map<Sample>(mapper: (sample: Sample, props: Readonly<Context>) => Input | undefined): Mapper<Sample, Input>
  scope<More extends object>(props: More): TrackingScope<Omit<Context, keyof More> & More, Input>
  track(mapper: (props: Readonly<Context>) => Input | undefined): Promise<unknown>
}

type HideReason = 'hidden' | 'pagehide'

type PageListener = (active: boolean, reason: HideReason) => void

export interface TrackingHandle {
  stop(): void
}

export interface DurationHandle extends TrackingHandle {
  start(): void
  pause(): void
  resume(): void
  end(): void
}

export interface DurationSample {
  durationMs: number
}

export interface VisibilitySample extends DurationSample {
  reason: 'exit' | 'hidden' | 'pagehide' | 'detached' | 'stop' | 'threshold'
}

export interface VisibilityOptions {
  ratio?: number
  minDurationMs?: number
  root?: Element | Document | null
}

export interface ProgressSample {
  progress: number
  milestone: number
}

export interface HeartbeatSample extends DurationSample {
  tick: number
}

export interface StateSample<Value> {
  value: Value
  previous: Value | undefined
}

export interface SessionSample extends DurationSample {
  phase: 'start' | 'end'
}

export interface EngagementSample extends DurationSample {
  reason: 'idle' | 'hidden' | 'pagehide' | 'stop'
}

export interface EngagementOptions {
  idleMs: number
  events?: readonly string[]
}

export interface ErrorSample {
  kind: 'manual' | 'error' | 'unhandledrejection'
  name: 'Error' | 'TypeError' | 'RangeError' | 'ReferenceError' | 'SyntaxError'
    | 'URIError' | 'EvalError' | 'AggregateError' | 'Unknown'
}

export interface HeatmapSample {
  x: number
  y: number
}

export interface MediaSample {
  phase: 'play' | 'pause' | 'seek' | 'progress'
  positionSeconds: number
  durationSeconds?: number
  milestone?: number
}

export interface ActivitySample extends VisibilitySample {
  visibleMs: number
  activeMs: number
}

export interface ActivityOptions extends VisibilityOptions, EngagementOptions {
  activityTarget?: EventTarget
}

export interface TrackingOptions {
  /** Initial consent. Change it with setConsent before collecting further samples. */
  consent?: boolean
  /** Per-event inclusion probability. Defaults to 1. */
  sampleRate?: number
  random?: () => number
  queue?: TrackingQueueOptions
  /** Monotonic milliseconds on the same time origin as intersection entries. */
  clock?: () => number
  /** Schedule a callback and return its cancellation function. */
  schedule?: (callback: () => void, delayMs: number) => () => void
  document?: Document
  window?: Window
  intersectionObserver?: (
    callback: IntersectionObserverCallback,
    options: IntersectionObserverInit,
  ) => Pick<IntersectionObserver, 'observe' | 'disconnect' | 'takeRecords'>
  mutationObserver?: (callback: MutationCallback) => Pick<MutationObserver, 'observe' | 'disconnect'>
  onError?: (error: unknown) => void
}

function finite(value: number, minimum: number, maximum: number, error: string) {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError(error)
  }

  return value
}

function errorName(value: unknown): ErrorSample['name'] {
  const classes = [
    [TypeError, 'TypeError'],
    [RangeError, 'RangeError'],
    [ReferenceError, 'ReferenceError'],
    [SyntaxError, 'SyntaxError'],
    [URIError, 'URIError'],
    [EvalError, 'EvalError'],
    [AggregateError, 'AggregateError'],
    [Error, 'Error'],
  ] as const

  try {
    return classes.find(([constructor]) => value instanceof constructor)?.[1] ?? 'Unknown'
  } catch {
    return 'Unknown'
  }
}

/** Collect measurements and map them to the channel's own event contracts. */
export function createTracking<Input extends EventInput>(
  channel: TrackingChannel<Input>,
  trackerOptions: TrackerOptions,
  options: TrackingOptions = {},
) {
  const clock = options.clock ?? (() => globalThis.performance.now())
  const schedule = options.schedule ?? ((callback: () => void, delay: number) => {
    const timer = setTimeout(callback, delay)

    return () => clearTimeout(timer)
  })
  const stops = new Set<() => void>()
  const pending = new Set<Promise<unknown>>()
  const pages = new Map<Document | undefined, ReturnType<typeof pageSubscription>>()
  const mutationRoots = new Map<Node, ReturnType<typeof removalSubscription>>()
  const sampleRate = finite(options.sampleRate ?? 1, 0, 1, 'invalid_tracking_sample_rate')
  const random = options.random ?? Math.random
  let disposed = false
  let consent = new AbortController()
  let revision = 0
  if (options.consent === false) {
    consent.abort(new Error('tracking_consent_denied'))
  }

  if (!trackerOptions.transport && !trackerOptions.endpoint && !options.queue?.sendBatch) {
    throw new Error('missing_endpoint')
  }

  const queue = options.queue && createTrackingQueue(options.queue, trackerOptions, {
    schedule,
    window: options.window ?? options.document?.defaultView ?? globalThis.window,
    signal: () => consent.signal,
    report,
  })
  let erase = consent.signal.aborted ? queue?.purge() : undefined
  let eraseFailed = false
  void erase?.catch(error => {
    eraseFailed = true
    report(error)
  })

  function makeSender(signal: AbortSignal) {
    return channel.tracker({
      ...trackerOptions,
      async transport(event) {
        signal.throwIfAborted()
        if (queue) {
          return queue.enqueue(event, signal)
        }
        if (trackerOptions.transport) {
          return trackerOptions.transport(event)
        }

        const response = await fetch(trackerOptions.endpoint!, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(event),
          keepalive: trackerOptions.keepalive,
          signal,
        })
        if (!response.ok) {
          throw new Error('ingest_failed_' + response.status)
        }

        return response
      },
    }) as (event: string, properties: unknown) => Promise<unknown>
  }

  let send = makeSender(consent.signal)

  function report(error: unknown) {
    try {
      options.onError?.(error)
    } catch {
      // An error callback must not interrupt cleanup or reject an automatic dispatch.
    }
  }

  function enqueue(event: string, properties: unknown) {
    const dispatch = send
    const { signal } = consent
    const delivery = Promise.resolve().then(() => {
      if (!signal.aborted) {
        return dispatch(event, properties)
      }
    })
    pending.add(delivery)
    void delivery.then(
      () => pending.delete(delivery),
      (error: unknown) => {
        pending.delete(delivery)
        if (!signal.aborted) {
          report(error)
        }
      },
    )

    return delivery
  }

  function track(...[event, properties]: TrackArgs<Input>) {
    if (disposed) {
      return Promise.reject(new Error('tracking_disposed'))
    }

    return allowed() ? enqueue(event, properties) : Promise.resolve()
  }

  function allowed() {
    return !consent.signal.aborted && sampleRate > 0 && (sampleRate === 1 || random() < sampleRate)
  }

  function emit<Sample>(map: Mapper<Sample, Input>, sample: Sample) {
    try {
      if (!allowed()) {
        return
      }

      const signal = consent.signal
      const result = map(sample)
      if (result !== undefined && !signal.aborted) {
        void enqueue(result.event, result.properties)
      }
    } catch (error) {
      report(error)
    }
  }

  function requireActive() {
    if (disposed) {
      throw new Error('tracking_disposed')
    }
    consent.signal.throwIfAborted()
  }

  function manage(cleanup: () => void): TrackingHandle {
    const stop = () => {
      if (stops.delete(stop)) {
        cleanup()
      }
    }
    stops.add(stop)

    return { stop }
  }

  async function flush() {
    const results = await Promise.allSettled([...pending])
    if (!queue) {
      return results
    }

    return [...results, ...await Promise.allSettled([consent.signal.aborted && erase ? erase : queue.flush()])]
  }

  function stopAll() {
    for (const stop of stops) {
      try {
        stop()
      } catch (error) {
        report(error)
      }
    }
  }

  function dispose() {
    disposed = true
    stopAll()
    queue?.close()

    return flush()
  }

  async function setConsent(allowed: boolean) {
    const current = ++revision
    if (!allowed) {
      consent.abort(new Error('tracking_consent_denied'))
      stopAll()
      erase = queue?.purge()
    } else if (eraseFailed) {
      erase = queue?.purge()
    }
    if (erase) {
      try {
        await erase
        eraseFailed = false
      } catch (error) {
        eraseFailed = true
        report(error)
        throw error
      }
    }
    if (allowed && current === revision && !disposed) {
      await queue?.grant()
      if (current !== revision || !consent.signal.aborted) {
        return
      }
      consent = new AbortController()
      send = makeSender(consent.signal)
      queue?.start()
    }
  }

  function scope<Context extends object>(context: Context): TrackingScope<Context, Input> {
    const props = Object.freeze({ ...context })

    return {
      props,
      map: mapper => sample => mapper(sample, props),
      scope: more => scope({ ...props, ...more } as Omit<Context, keyof typeof more> & typeof more),
      track: mapper => {
        if (disposed) {
          return Promise.reject(new Error('tracking_disposed'))
        }
        if (!allowed()) {
          return Promise.resolve()
        }

        const signal = consent.signal
        const result = mapper(props)

        return result && !signal.aborted ? enqueue(result.event, result.properties) : Promise.resolve()
      },
    }
  }

  function duration(map: Mapper<DurationSample, Input>): DurationHandle {
    requireActive()
    let started = false
    let ended = false
    let since: number | undefined
    let accumulated = 0

    function pause() {
      if (since !== undefined) {
        accumulated += Math.max(0, clock() - since)
        since = undefined
      }
    }

    const { stop } = manage(() => {
      ended = true
      if (started) {
        pause()
        emit(map, { durationMs: accumulated })
      }
    })

    return {
      start() {
        if (!started && !ended) {
          since = clock()
          started = true
        }
      },
      pause,
      resume() {
        if (started && !ended && since === undefined) {
          since = clock()
        }
      },
      end: stop,
      stop,
    }
  }

  function browserDocument() {
    return options.document ?? options.window?.document ?? globalThis.document
  }

  function pageSubscription(doc: Document | undefined) {
    const win = options.window ?? doc?.defaultView ?? globalThis.window
    const listeners = new Set<PageListener>()
    let pageHidden = false
    let active = doc?.visibilityState !== 'hidden'
    let revision = 0
    const sync = (reason: HideReason) => {
      const next = !pageHidden && doc?.visibilityState !== 'hidden'
      if (active === next) {
        return
      }

      active = next
      const current = ++revision

      for (const listener of [...listeners]) {
        if (current !== revision) {
          break
        }
        if (listeners.has(listener)) {
          try {
            listener(next, reason)
          } catch (error) {
            report(error)
          }
        }
      }
    }
    const onVisibility = () => sync('hidden')
    const onPageHide = () => {
      pageHidden = true
      sync('pagehide')
    }
    const onPageShow = () => {
      pageHidden = false
      sync('hidden')
    }

    return {
      add(listener: PageListener) {
        if (!listeners.size) {
          doc?.addEventListener('visibilitychange', onVisibility)
          win?.addEventListener('pagehide', onPageHide)
          win?.addEventListener('pageshow', onPageShow)
        }
        listeners.add(listener)

        return active
      },
      remove(listener: PageListener) {
        listeners.delete(listener)
        if (!listeners.size) {
          doc?.removeEventListener('visibilitychange', onVisibility)
          win?.removeEventListener('pagehide', onPageHide)
          win?.removeEventListener('pageshow', onPageShow)
          pages.delete(doc)
        }
      },
    }
  }

  function page(doc: Document | undefined, onShow: () => void, onHide: (reason: HideReason) => void) {
    let subscription: ReturnType<typeof pageSubscription> | undefined
    let active = false
    const listener: PageListener = (next, reason) => {
      if (next === active) {
        return
      }

      active = next
      if (next) {
        onShow()
      } else {
        onHide(reason)
      }
    }

    return {
      start() {
        subscription = pages.get(doc) ?? pageSubscription(doc)
        pages.set(doc, subscription)
        listener(subscription.add(listener), 'hidden')
      },
      stop() {
        active = false
        subscription?.remove(listener)
        subscription = undefined
      },
      get active() {
        return active
      },
    }
  }

  function removalSubscription(root: Node, create: NonNullable<TrackingOptions['mutationObserver']>) {
    const listeners = new Set<() => void>()
    const observer = create((records) => {
      if (!records.some(record => record.removedNodes.length > 0)) {
        return
      }

      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          try {
            listener()
          } catch (error) {
            report(error)
          }
        }
      }
    })

    try {
      observer.observe(root, { childList: true, subtree: true })
    } catch (error) {
      observer.disconnect()
      throw error
    }

    return {
      add(listener: () => void) {
        listeners.add(listener)

        return () => {
          listeners.delete(listener)
          if (!listeners.size) {
            observer.disconnect()
            mutationRoots.delete(root)
          }
        }
      },
    }
  }

  function observeDetach(
    element: Element,
    create: NonNullable<TrackingOptions['mutationObserver']> | undefined,
    detach: () => void,
  ) {
    const doc = element.ownerDocument
    const observed = new Map<Node, () => void>()
    const sync = () => {
      if (!element.isConnected || element.ownerDocument !== doc) {
        detach()

        return
      }
      if (!create) {
        return
      }

      const roots = new Set<Node>([doc])
      let root = element.getRootNode()

      while (root !== doc && 'host' in root) {
        roots.add(root)
        root = (root as ShadowRoot).host.getRootNode()
      }

      for (const next of roots) {
        if (!observed.has(next)) {
          const subscription = mutationRoots.get(next) ?? removalSubscription(next, create)
          mutationRoots.set(next, subscription)
          observed.set(next, subscription.add(sync))
        }
      }

      for (const [previous, stop] of observed) {
        if (!roots.has(previous)) {
          stop()
          observed.delete(previous)
        }
      }
    }

    return {
      sync,
      stop() {
        for (const stop of observed.values()) {
          stop()
        }

        observed.clear()
      },
    }
  }

  function observeVisibility(
    element: Element,
    map: Mapper<VisibilitySample, Input> | undefined,
    settings: VisibilityOptions,
    once: boolean,
    activity?: { settings: ActivityOptions; map: Mapper<ActivitySample, Input> },
  ): TrackingHandle {
    requireActive()
    const ratio = finite(settings.ratio ?? 0.5, 0, 1, 'invalid_visibility_ratio')
    const minimum = finite(settings.minDurationMs ?? 0, 0, Infinity, 'invalid_visibility_duration')
    const idleMs = activity ? finite(activity.settings.idleMs, 1, 2_147_483_647, 'invalid_engagement_idle') : 0
    const activityEvents = activity ? [...new Set(activity.settings.events ?? ['pointerdown', 'keydown'])] : []
    const activityTarget = activity?.settings.activityTarget ?? element
    const doc = options.document ?? element.ownerDocument
    const win = (options.window ?? doc.defaultView) as (Window & typeof globalThis) | null
    const Intersection = win?.IntersectionObserver ?? globalThis.IntersectionObserver
    const Mutation = win?.MutationObserver ?? globalThis.MutationObserver
    const createIntersection = options.intersectionObserver ?? (Intersection
      ? (callback: IntersectionObserverCallback, settings: IntersectionObserverInit) => new Intersection(callback, settings)
      : undefined)
    if (!createIntersection) {
      throw new Error('intersection_observer_unavailable')
    }
    if (!element.isConnected) {
      throw new Error('tracking_element_detached')
    }

    let observer: ReturnType<typeof createIntersection> | undefined
    let observedAt = 0
    let since: number | undefined
    let activeFrom: number | undefined
    let activeUntil = 0
    let activeMs = 0
    let generation = 0
    let cancelTimer: (() => void) | undefined
    let stopped = false
    let impressionReported = false
    let stopReason: VisibilitySample['reason'] = 'stop'
    const mutations = observeDetach(element, options.mutationObserver ?? (Mutation
      ? callback => new Mutation(callback)
      : undefined), () => finish('detached'))
    const lifecycle = page(doc, reconnect, hide)

    function checkConnection() {
      mutations.sync()
    }

    function endSpan(reason: VisibilitySample['reason'], at: number) {
      cancelTimer?.()
      cancelTimer = undefined
      if (since === undefined) {
        return
      }

      const durationMs = Math.max(0, at - since)
      const measuredActive = activeMs + (activeFrom === undefined ? 0 : Math.max(0, Math.min(at, activeUntil) - activeFrom))
      since = undefined
      activeFrom = undefined
      activeMs = 0

      if (durationMs >= minimum && (once || durationMs > 0)) {
        if (once) {
          impressionReported = true
          finish(reason)
        }

        if (activity) {
          emit(activity.map, { durationMs, reason, visibleMs: durationMs, activeMs: measuredActive })
        } else if (map) {
          emit(map, { durationMs, reason })
        }
      }
    }

    function recordActivity() {
      drain()
      checkConnection()
      if (stopped || since === undefined) {
        return
      }

      const now = clock()
      if (activeFrom === undefined || now >= activeUntil) {
        if (activeFrom !== undefined) {
          activeMs += activeUntil - activeFrom
        }
        activeFrom = now
      }
      activeUntil = now + idleMs
    }

    function checkImpression() {
      drain()
      checkConnection()
      if (!stopped && lifecycle.active && since !== undefined) {
        const now = clock()
        const remaining = minimum - (now - since)
        if (remaining > 0) {
          cancelTimer?.()
          cancelTimer = schedule(checkImpression, remaining)
        } else {
          endSpan('threshold', now)
        }
      }
    }

    function process(entries: readonly IntersectionObserverEntry[]) {
      for (const entry of entries) {
        if (stopped || impressionReported || entry.target !== element) {
          continue
        }

        const at = Math.max(observedAt, Math.min(entry.time, clock()))
        if (entry.isIntersecting && entry.intersectionRatio >= ratio) {
          since ??= at
        } else {
          endSpan('exit', at)
        }
      }
    }

    function drain() {
      if (observer) {
        process(observer.takeRecords())
      }
    }

    function disconnect() {
      generation++
      observer?.disconnect()
      observer = undefined
    }

    function reconnect() {
      checkConnection()
      if (stopped) {
        return
      }

      observedAt = clock()
      const revision = ++generation
      observer = createIntersection!((entries) => {
        if (stopped || revision !== generation) {
          return
        }

        process(entries)
        checkConnection()
        if (once && !stopped) {
          checkImpression()
        }
      }, { root: settings.root, threshold: ratio })
      observer.observe(element)
    }

    function hide(reason: 'hidden' | 'pagehide') {
      drain()
      disconnect()
      endSpan(reason, clock())
    }

    const handle = manage(() => {
      try {
        if (stopReason === 'stop') {
          drain()
        }
      } finally {
        stopped = true
        disconnect()
        lifecycle.stop()
        mutations.stop()

        for (const type of activityEvents) {
          activityTarget.removeEventListener(type, recordActivity)
        }

        endSpan(stopReason, clock())
      }
    })

    function finish(reason: VisibilitySample['reason']) {
      if (stopped) {
        return
      }

      stopReason = reason
      handle.stop()
    }

    try {
      mutations.sync()

      for (const type of activityEvents) {
        activityTarget.addEventListener(type, recordActivity, { passive: true })
      }

      lifecycle.start()
    } catch (error) {
      handle.stop()
      throw error
    }

    return handle
  }

  function visibility(element: Element, map: Mapper<VisibilitySample, Input>, settings: VisibilityOptions = {}) {
    return observeVisibility(element, map, settings, false)
  }

  function impression(element: Element, map: Mapper<VisibilitySample, Input>, settings: VisibilityOptions = {}) {
    return observeVisibility(element, map, settings, true)
  }

  function activity(element: Element, map: Mapper<ActivitySample, Input>, settings: ActivityOptions) {
    return observeVisibility(element, undefined, settings, false, { settings, map })
  }

  function heatmap(element: Element, map: Mapper<HeatmapSample, Input>) {
    requireActive()
    const point = (source: Event) => {
      const { clientX, clientY } = source as PointerEvent
      const { left, top, width, height } = element.getBoundingClientRect()
      const x = (clientX - left) / width
      const y = (clientY - top) / height
      if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1) {
        emit(map, { x, y })
      }
    }
    element.addEventListener('pointerup', point, { passive: true })

    return manage(() => element.removeEventListener('pointerup', point))
  }

  function media(
    element: HTMLMediaElement,
    map: Mapper<MediaSample, Input>,
    settings: { milestones?: readonly number[] } = {},
  ) {
    requireActive()

    function sample(phase: MediaSample['phase'], milestone?: number) {
      const positionSeconds = element.currentTime
      const duration = element.duration
      if (Number.isFinite(positionSeconds) && positionSeconds >= 0) {
        const durationSeconds = Number.isFinite(duration) && duration >= 0 ? duration : undefined
        emit(map, { phase, positionSeconds, durationSeconds, milestone })
      }
    }

    const watchProgress = () => observeProgress(settings.milestones ?? [0.25, 0.5, 0.75, 1],
      ({ milestone }) => sample('progress', milestone))
    let milestones = watchProgress()
    const listeners = {
      play: () => sample('play'),
      pause: () => sample('pause'),
      seeked: () => sample('seek'),
      timeupdate: () => {
        const fraction = element.currentTime / element.duration
        if (!element.seeking && element.duration > 0 && Number.isFinite(element.duration) && Number.isFinite(fraction)) {
          milestones.update(Math.min(1, Math.max(0, fraction)))
        }
      },
      emptied: () => {
        milestones.stop()
        milestones = watchProgress()
      },
    }

    for (const [type, listener] of Object.entries(listeners)) {
      element.addEventListener(type, listener)
    }

    return manage(() => {
      milestones.stop()

      for (const [type, listener] of Object.entries(listeners)) {
        element.removeEventListener(type, listener)
      }
    })
  }

  function event(target: EventTarget, type: string, map: Mapper<Event, Input>) {
    requireActive()
    const listener = (source: Event) => emit(map, source)
    target.addEventListener(type, listener)

    return manage(() => target.removeEventListener(type, listener))
  }

  function click(target: EventTarget, map: Mapper<Event, Input>) {
    return event(target, 'click', map)
  }

  function observeProgress(milestones: readonly number[], notify: (sample: ProgressSample) => void) {
    requireActive()
    const thresholds = [...new Set(milestones.map(value => finite(value, 0, 1, 'invalid_milestone')))]
      .sort((a, b) => a - b)
    let next = 0
    let stopped = false
    const { stop } = manage(() => {
      stopped = true
    })

    return {
      update(value: number) {
        if (stopped) {
          return
        }

        const progress = finite(value, 0, 1, 'invalid_progress')

        while (!stopped && next < thresholds.length && progress >= thresholds[next]!) {
          const milestone = thresholds[next++]!
          notify({ progress, milestone })
        }
      },
      stop,
    }
  }

  function progress(milestones: readonly number[], map: Mapper<ProgressSample, Input>) {
    return observeProgress(milestones, sample => emit(map, sample))
  }

  function scroll(target: Element | Window, milestones: readonly number[], map: Mapper<ProgressSample, Input>) {
    const progressHandle = progress(milestones, map)
    const sample = () => {
      const element = 'scrollY' in target ? target.document.scrollingElement : target
      if (element && element.scrollHeight > element.clientHeight) {
        progressHandle.update(Math.min(1, Math.max(0,
          element.scrollTop / (element.scrollHeight - element.clientHeight),
        )))
      }
    }
    target.addEventListener('scroll', sample, { passive: true })
    const handle = manage(() => {
      target.removeEventListener('scroll', sample)
      progressHandle.stop()
    })
    sample()

    return handle
  }

  function heartbeat(intervalMs: number, map: Mapper<HeartbeatSample, Input>) {
    requireActive()
    finite(intervalMs, 1, 2_147_483_647, 'invalid_heartbeat_interval')
    let tick = 0
    let previous = 0
    let cancel: (() => void) | undefined
    const lifecycle = page(browserDocument(), () => {
      previous = clock()
      cancel = schedule(onTick, intervalMs)
    }, () => cancel?.())
    const handle = manage(() => {
      lifecycle.stop()
      cancel?.()
    })

    function onTick() {
      if (!lifecycle.active) {
        return
      }

      const now = clock()
      const durationMs = Math.max(0, now - previous)
      previous = now
      cancel = schedule(onTick, intervalMs)
      emit(map, { durationMs, tick: ++tick })
    }

    lifecycle.start()

    return handle
  }

  function engagement(target: EventTarget, map: Mapper<EngagementSample, Input>, settings: EngagementOptions) {
    requireActive()
    const idleMs = finite(settings.idleMs, 1, 2_147_483_647, 'invalid_engagement_idle')
    const events = [...new Set(settings.events ?? ['pointerdown', 'keydown'])]
    let since: number | undefined
    let lastActivity = 0
    let cancel: (() => void) | undefined
    const lifecycle = page(browserDocument(), () => {}, end)

    function end(reason: EngagementSample['reason']) {
      cancel?.()
      cancel = undefined
      if (since !== undefined) {
        const durationMs = Math.max(0, Math.min(clock(), lastActivity + idleMs) - since)
        since = undefined
        if (durationMs > 0) {
          emit(map, { durationMs, reason })
        }
      }
    }

    function activity() {
      if (!lifecycle.active) {
        return
      }

      const now = clock()
      if (since !== undefined && now - lastActivity >= idleMs) {
        end('idle')
      }

      if (lifecycle.active) {
        since ??= now
        lastActivity = now
        cancel?.()
        cancel = schedule(() => end('idle'), idleMs)
      }
    }

    for (const type of events) {
      target.addEventListener(type, activity, { passive: true })
    }

    const handle = manage(() => {
      lifecycle.stop()

      for (const type of events) {
        target.removeEventListener(type, activity)
      }

      end('stop')
    })
    lifecycle.start()

    return handle
  }

  function session(map: Mapper<SessionSample, Input>) {
    const span = duration(sample => map({ phase: 'end', ...sample }))
    span.start()
    emit(map, { phase: 'start', durationMs: 0 })

    return span
  }

  function state<Value>(map: Mapper<StateSample<Value>, Input>) {
    requireActive()
    const { signal } = consent
    let initialized = false
    let previous: Value | undefined

    return {
      set(value: Value) {
        if (!disposed && !signal.aborted && (!initialized || !Object.is(value, previous))) {
          const sample = { value, previous }
          initialized = true
          previous = value
          emit(map, sample)
        }
      },
    }
  }

  function gauge(map: Mapper<number, Input>) {
    requireActive()
    const { signal } = consent

    return {
      record(value: number) {
        if (!disposed && !signal.aborted) {
          emit(map, finite(value, -Infinity, Infinity, 'invalid_gauge'))
        }
      },
    }
  }

  function error(cause: unknown, map: Mapper<ErrorSample, Input>) {
    requireActive()
    emit(map, { kind: 'manual', name: errorName(cause) })
  }

  function errors(target: EventTarget, map: Mapper<ErrorSample, Input>) {
    requireActive()
    const onError = (source: Event) => emit(map, {
      kind: 'error',
      name: errorName((source as ErrorEvent).error),
    } satisfies ErrorSample)
    const onRejection = (source: Event) => emit(map, {
      kind: 'unhandledrejection',
      name: errorName((source as PromiseRejectionEvent).reason),
    } satisfies ErrorSample)
    target.addEventListener('error', onError)
    target.addEventListener('unhandledrejection', onRejection)

    return manage(() => {
      target.removeEventListener('error', onError)
      target.removeEventListener('unhandledrejection', onRejection)
    })
  }

  return {
    track,
    scope,
    setConsent,
    duration,
    visibility,
    impression,
    exposure: visibility,
    engagement,
    activity,
    heatmap,
    media,
    event,
    click,
    scroll,
    progress,
    heartbeat,
    session,
    state,
    gauge,
    error,
    errors,
    flush,
    dispose,
  }
}
