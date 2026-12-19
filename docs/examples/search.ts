import { defineChannel, prop } from 'floven'

export const search = defineChannel('search', {
  retention: { production: '30d' },
  events: {
    search_completed: {
      hasResults: prop.boolean(),
    },
  },
})
