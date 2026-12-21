<script setup lang="ts">
import { computed, ref } from 'vue'
import { withBase } from 'vitepress'

const retried = ref(false)
const days = ref(14)
const enough = computed(() => days.value > 30)
</script>

<template>
  <section class="fl-section">
    <div class="fl-section-head">
      <h2 class="fl-section-title">Can you trust the count?</h2>
      <p class="fl-section-sub">
        See how retries and missing history affect a metric.
      </p>
    </div>
    <div class="fl-callout-grid">
      <article>
        <h3>Does a retry count twice?</h3>
        <p>A phone reported an export. ClickHouse stored <code>feature_used</code>, but the reply was lost. Retry with the same ID and timestamp.</p>
        <div class="trace" aria-live="polite" aria-atomic="true">
          <div><span>Event ID</span><strong>use-42</strong></div>
          <div><span>First response</span><strong>Lost</strong></div>
          <div><span>HTTP requests</span><strong>{{ retried ? '2' : '1' }}</strong></div>
          <div class="result"><span>Count with FINAL</span><strong>1</strong></div>
        </div>
        <p class="outcome" aria-live="polite">{{ retried
          ? '200 written. Both inserts share a sorting key, so FINAL counts one event.'
          : 'The first export already counts. Changing its ID on retry would count it twice.' }}</p>
        <div class="actions">
          <button type="button" @click="retried = !retried">{{ retried ? 'Reset example' : 'Retry use-42' }}</button>
          <a :href="withBase('/delivery#retry-a-lost-response')">Reproduce the retry →</a>
        </div>
      </article>
      <article>
        <h3>Can you measure a 30-day return?</h3>
        <p>The metric needs both visits. Use <code>floven check</code> to see whether the channel keeps the first visit long enough.</p>
        <div class="trace" aria-live="polite" aria-atomic="true">
          <div><span>Metric</span><strong>returns</strong></div>
          <div><span>Return after</span><strong>30 days</strong></div>
          <div><span>Channel TTL</span><strong>{{ days }} days</strong></div>
          <div class="result" :class="{ issue: !enough }"><span>floven check</span><strong>{{ enough ? 'Passed' : 'Insufficient' }}</strong></div>
        </div>
        <p class="outcome" aria-live="polite">
          <template v-if="enough">The TTL covers the return window. Extending it cannot restore visits that already expired.</template>
          <template v-else><code>metric_insufficient_history</code> — the first visit expires 16 days before the return.</template>
        </p>
        <div class="actions">
          <button type="button" @click="days = enough ? 14 : 90">Try {{ enough ? 14 : 90 }}-day TTL</button>
          <a :href="withBase('/delivery#check-the-history-behind-a-metric')">Run the check →</a>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
article { display: flex; flex-direction: column; min-width: 0; border: 1px solid var(--vp-c-divider); border-radius: 14px; padding: clamp(16px, 3vw, 26px); }
h3 { margin: 0; font-size: 19px; font-weight: 620; letter-spacing: -.02em; }
article > p:first-of-type { margin-bottom: auto; padding-bottom: 16px; }
p { color: var(--vp-c-text-2); font-size: 14px; line-height: 1.55; margin: 10px 0 18px; }
.trace { margin-top: 0; padding: 12px 16px; background: var(--fl-surface-1); border-radius: 9px; font: 13px/1.6 var(--vp-font-family-mono); }
.trace > div, .actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.trace > div { padding: 4px 0; }
.trace .result { color: var(--vp-c-brand-1); border-top: 1px solid var(--vp-c-divider); margin-top: 6px; padding-top: 10px; }
.trace .issue { color: var(--vp-c-warning-1); }
.outcome { min-height: 3.1em; margin: 12px 0 0; overflow-wrap: anywhere; }
.actions { margin-top: 16px; font-size: 13px; font-weight: 550; }
.actions button { background: var(--vp-button-brand-bg); color: var(--vp-button-brand-text); padding: 8px 14px; min-height: 44px; border-radius: 7px; }
.actions button:hover { background: var(--vp-button-brand-hover-bg); }
.actions a { color: var(--vp-c-brand-1); padding: 10px 0; min-height: 44px; }
@media (max-width: 639px) {
  article { border: 0; border-radius: 0; border-top: 1px solid var(--vp-c-divider); padding: 20px 0 6px; }
  p { font-size: 15px; }
  .trace { font-size: 13px; padding-inline: 12px; }
  .actions { margin-top: 12px; font-size: 14px; }
  .actions button { padding-inline: 12px; }
  .actions a { text-decoration: none; }
}
</style>
