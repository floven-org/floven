import { product } from './product'

const track = product.tracker({ endpoint: '/v1/events' })

await track('feature_used', { feature: 'export', plan: 'pro' })
