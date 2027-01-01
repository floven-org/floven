import { defineConfig } from 'vitepress';

const base = process.env.DOCS_BASE ?? '/';

export default defineConfig({
  title: 'Floven',
  description: 'One contract from track() to TTL. TypeScript event ingestion for ClickHouse.',
  base,
  lang: 'en-US',
  lastUpdated: true,
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}favicon.svg` }]],
  themeConfig: {
    logo: { light: '/logo-light.svg', dark: '/logo-dark.svg' },
    siteTitle: 'Floven',
    nav: [
      { text: 'Overview', link: '/overview' },
      { text: 'Quickstart', link: '/getting-started' },
      {
        text: 'Analytics',
        items: [
          { text: 'Tracking', link: '/tracking' },
          { text: 'Journeys', link: '/journeys' },
          { text: 'Metrics', link: '/metrics' },
        ],
      },
      { text: 'Codegen', link: '/clients' },
      { text: 'CLI', link: '/developer-workflow' },
      {
        text: 'Operations',
        items: [
          { text: 'Delivery guarantees', link: '/delivery' },
          { text: 'HTTP Ingress', link: '/http-ingress' },
          { text: 'Kafka', link: '/kafka' },
          { text: 'Schema CI', link: '/schema-guardrails' },
        ],
      },
    ],
    sidebar: [
      {
        text: 'Overview',
        items: [
          { text: 'What is Floven', link: '/overview' },
          { text: 'Core concepts', link: '/concepts' },
          { text: 'Choosing an approach', link: '/alternatives' },
        ],
      },
      {
        text: 'Get started',
        items: [
          { text: 'Quickstart', link: '/getting-started' },
        ],
      },
      {
        text: 'Analytics',
        items: [
          { text: 'Tracking', link: '/tracking' },
          { text: 'Journeys', link: '/journeys' },
          { text: 'Metrics', link: '/metrics' },
        ],
      },
      {
        text: 'Guides',
        items: [
          { text: 'Multi-app', link: '/apps' },
          { text: 'Codegen', link: '/clients' },
          { text: 'CLI', link: '/developer-workflow' },
          { text: 'Schema CI', link: '/schema-guardrails' },
          { text: 'Delivery guarantees', link: '/delivery' },
          { text: 'HTTP Ingress', link: '/http-ingress' },
          { text: 'Kafka', link: '/kafka' },
        ],
      },
    ],
    socialLinks: [{ icon: 'github', link: 'https://github.com/floven-org/floven' }],
    search: { provider: 'local' },
    footer: { message: 'Released under the MIT License.', copyright: '© 2026 Floven' },
  },
});
