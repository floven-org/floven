import type { TrackingHandle } from './index.js'

type Effect = (setup: () => void | (() => void), dependencies: readonly unknown[]) => void

/**
 * Pass React's useEffect, then use the returned hook in a component.
 * For conditionally mounted elements, pass the element from state / a callback ref rather than a ref object.
 */
export function createUseTracking(useEffect: Effect) {
  return function useTracking<Element>(
    target: Element | null | { current: Element | null },
    setup: (element: Element) => TrackingHandle | undefined,
  ) {
    useEffect(() => {
      const element = target && typeof target === 'object' && 'current' in target ? target.current : target
      if (element != null) {
        const handle = setup(element as Element)

        return () => handle?.stop()
      }
    }, [target, setup])
  }
}
