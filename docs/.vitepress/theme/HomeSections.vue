<script setup lang="ts">
import { withBase } from 'vitepress';
import FlovenDiagram from './FlovenDiagram.vue';

const pillars = [
  {
    title: 'Define once, use everywhere',
    desc: 'Declare allowlisted events and retention in one TypeScript file. Get types, validation, ClickHouse DDL, and a typed tracker automatically.',
    href: '/getting-started',
    link: 'Quickstart →',
  },
  {
    title: 'Reject unexpected fields',
    desc: 'Unknown properties fail at compile time in the tracker and return 422 on direct HTTP requests before anything reaches the queue.',
    href: '/http-ingress',
    link: 'HTTP ingress →',
  },
  {
    title: 'Enforce TTL & privacy in CI',
    desc: 'Run an independent CI policy to catch forbidden column names, unsafe ALTERs, and TTL values above your limit.',
    href: '/schema-guardrails',
    link: 'Schema guardrails →',
  },
];
</script>

<template>
  <div class="fl-home-wrap">
    <section class="fl-section">
      <div class="fl-section-head">
        <h2 class="fl-section-title">Start tracking product events</h2>
        <p class="fl-section-sub">
          Everything between your TypeScript contract and your ClickHouse tables — verifiable in CI and resilient in production.
        </p>
      </div>

      <div class="fl-card-grid">
        <a v-for="item in pillars" :key="item.href" class="fl-card" :href="withBase(item.href)">
          <div>
            <div class="fl-card-title">{{ item.title }}</div>
            <p class="fl-card-desc">{{ item.desc }}</p>
          </div>
          <span class="fl-card-link">{{ item.link }}</span>
        </a>
      </div>
    </section>

    <section class="fl-section">
      <div class="fl-section-head">
        <h2 class="fl-section-title">One contract, four synchronized outputs</h2>
        <p class="fl-section-sub">
          No duplicated schemas across clients, servers, and migrations. Change the channel once and verify every layer locally.
        </p>
      </div>

      <FlovenDiagram
        name="contract-flow"
        caption="One TypeScript channel drives typed clients, strict HTTP ingress, CI contract/DDL checks, and plain ClickHouse tables."
      />
    </section>

    <section class="fl-section fl-card-grid">
      <a class="fl-card" :href="withBase('/clients')">
        <div>
          <div class="fl-card-kicker">Multi-language</div>
          <div class="fl-card-title">One contract, six typed SDKs</div>
          <p class="fl-card-desc">
            Generate clients for TypeScript, Swift, Kotlin, Dart, Go, and Rust with shared validation, offline queues, and consent purging.
          </p>
        </div>
        <span class="fl-card-link">SDK Codegen →</span>
      </a>

      <a class="fl-card" :href="withBase('/metrics')">
        <div>
          <div class="fl-card-kicker">Verification</div>
          <div class="fl-card-title">Test the numbers you report</div>
          <p class="fl-card-desc">
            Replay synthetic events through the mapper and SQL. Catch a 30-day return metric backed by just 14 days of history before deployment.
          </p>
        </div>
        <span class="fl-card-link">Testable metrics →</span>
      </a>

      <a class="fl-card" :href="withBase('/alternatives')">
        <div>
          <div class="fl-card-kicker">No lock-in</div>
          <div class="fl-card-title">Your app. Your ClickHouse tables.</div>
          <p class="fl-card-desc">
            Runs in your own process with zero extra containers. Keep your SQL, Grafana, Metabase, or custom analytics API.
          </p>
        </div>
        <span class="fl-card-link">Compare alternatives →</span>
      </a>
    </section>
  </div>
</template>
