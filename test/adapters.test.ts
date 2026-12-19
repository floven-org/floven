import { expect, test } from 'bun:test'
import { bindTrackingAppState } from '../src/tracking/native.js'
import { createUseTracking } from '../src/tracking/react.js'
import { createTrackingDirective } from '../src/tracking/vue.js'
import type { AppStateSource } from '../src/tracking/native.js'

test('React resolves refs when the effect runs and stops its registration on cleanup', () => {
  let effect: (() => void | (() => void)) | undefined
  const useTracking = createUseTracking(setup => {
    effect = setup
  })
  const element = { id: 'hero' }
  const ref: { current: typeof element | null } = { current: null }
  let stopped = 0
  useTracking(ref, target => {
    expect(target.id).toBe('hero')

    return { stop: () => {
      stopped++
    } }
  })
  expect(effect?.()).toBeUndefined()
  ref.current = element
  const cleanup = effect?.()
  cleanup?.()
  expect(stopped).toBe(1)
})

test('Vue stops the prior registration when the binding changes and on unmount', () => {
  const element = {}
  const directive = createTrackingDirective<object>()
  const calls: string[] = []
  const setup = (id: string) => (target: object) => {
    expect(target).toBe(element)
    calls.push('start ' + id)

    return { stop: () => {
      calls.push('stop ' + id)
    } }
  }
  const first = setup('first')
  const second = setup('second')
  directive.mounted(element, { value: first })
  directive.updated(element, { oldValue: first, value: first })
  directive.updated(element, { oldValue: first, value: second })
  directive.unmounted(element)
  directive.unmounted(element)
  expect(calls).toEqual(['start first', 'stop first', 'start second', 'stop second'])
})

test('React Native starts once per foreground interval and ignores events after stop', () => {
  let change: (state: string) => void = () => {}
  let removed = 0
  const appState: AppStateSource = {
    currentState: 'active',
    addEventListener(type, handler) {
      expect(type).toBe('change')
      change = handler

      return { remove: () => {
        removed++
      } }
    },
  }
  let started = 0
  let stopped = 0
  const handle = bindTrackingAppState(appState, () => {
    started++

    return { stop: () => {
      stopped++
    } }
  })
  change('active')
  change('background')
  change('inactive')
  change('active')
  handle.stop()
  change('active')
  handle.stop()
  expect([started, stopped, removed]).toEqual([2, 2, 1])
})
