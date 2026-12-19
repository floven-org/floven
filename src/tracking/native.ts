import type { TrackingHandle } from './index.js'

export interface AppStateSource {
  readonly currentState: string | null
  addEventListener(type: 'change', handler: (state: string) => void): { remove(): void }
}

/** Start a fresh tracking registration on each React Native foreground interval. */
export function bindTrackingAppState(appState: AppStateSource, start: () => TrackingHandle): TrackingHandle {
  let handle: TrackingHandle | undefined
  let stopped = false

  function finish() {
    const current = handle
    handle = undefined
    current?.stop()
  }

  function update(state: string) {
    if (stopped) {
      return
    }
    if (state === 'active') {
      handle ??= start()
    } else {
      finish()
    }
  }

  const listener = appState.addEventListener('change', update)

  try {
    update(appState.currentState ?? '')
  } catch (error) {
    listener.remove()
    throw error
  }

  return {
    stop() {
      if (stopped) {
        return
      }
      stopped = true

      try {
        listener.remove()
      } finally {
        finish()
      }
    },
  }
}
