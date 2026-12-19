import { defineChannel, prop } from '@floven/sdk'

const block = prop.enum(['hero', 'pricing', 'reviews'])

export const blocks = defineChannel('blocks', {
  retention: '30d',
  events: {
    seen: { block },
    viewed: { block, ms: prop.duration('ms') },
    clicked: { block },
  },
})
