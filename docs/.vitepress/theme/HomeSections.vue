<script setup lang="ts">
import { withBase } from 'vitepress';
import DeliveryExamples from './DeliveryExamples.vue';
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
    <DeliveryExamples />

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

      <FlovenDiagram name="contract-flow" />
    </section>

    <section class="fl-section fl-card-grid">
      <a class="fl-card" :href="withBase('/clients')">
        <div>
          <div class="fl-card-title">One contract, six typed SDKs</div>
          <p class="fl-card-desc">
            Generate TypeScript, Swift, Kotlin, Dart, Go, and Rust clients. Add persistent queues on the web, React Native, iOS, Android, and Flutter.
          </p>
        </div>
        <span class="fl-card-link">SDK Codegen →</span>
      </a>

      <a class="fl-card" :href="withBase('/metrics')">
        <div>
          <div class="fl-card-title">Test the numbers you report</div>
          <p class="fl-card-desc">
            Replay known events through your mapper and SQL. Check the result against an expected count or conversion rate before changing a live metric.
          </p>
        </div>
        <span class="fl-card-link">Testable metrics →</span>
      </a>

      <a class="fl-card" :href="withBase('/alternatives')">
        <div>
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
