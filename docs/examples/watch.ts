import { createTracking } from '@floven/sdk/tracking'
import { blocks } from './blocks'

const tracking = createTracking(blocks, { endpoint: '/v1/blocks', keepalive: true })

export function watchBlock(element: Element, block: 'hero' | 'pricing' | 'reviews') {
  const settings = { ratio: 0.5, minDurationMs: 100 }
  const handles = [
    tracking.impression(element, () => ({ event: 'seen', properties: { block } }), settings),
    tracking.visibility(
      element,
      ({ durationMs }) => ({
        event: 'viewed',
        properties: { block, ms: Math.round(durationMs) },
      }),
      settings,
    ),
    tracking.click(element, () => ({ event: 'clicked', properties: { block } })),
  ]

  return () => handles.forEach((handle) => handle.stop())
}

export const closeTracking = () => tracking.dispose()
