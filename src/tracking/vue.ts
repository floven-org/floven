import type { TrackingHandle } from './index.js'

type Setup<Element> = (element: Element) => TrackingHandle | undefined

type Binding<Element> = {
  value?: Setup<Element> | null
  oldValue?: Setup<Element> | null
}

/** Register as a Vue 3 custom directive and pass an element setup function as its value. */
export function createTrackingDirective<Element extends object>() {
  const handles = new WeakMap<Element, TrackingHandle>()

  function unmounted(element: Element) {
    const handle = handles.get(element)
    handles.delete(element)
    handle?.stop()
  }

  function mounted(element: Element, { value }: Binding<Element>) {
    const handle = value?.(element)
    if (handle) {
      handles.set(element, handle)
    }
  }

  return {
    mounted,
    updated(element: Element, binding: Binding<Element>) {
      if (binding.value !== binding.oldValue) {
        unmounted(element)
        mounted(element, binding)
      }
    },
    unmounted,
  }
}
