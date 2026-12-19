import { defineChannel, prop } from '@floven/sdk'

export const product = defineChannel('product', {
  retention: { production: '90d' },
  events: {
    feature_used: {
      feature: prop.enum(['search', 'export', 'share']),
      plan: prop.enum(['free', 'pro']),
    },
  },
})
