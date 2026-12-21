<script setup lang="ts">
defineProps<{
  name: 'contract-flow' | 'delivery' | 'apps'
  caption?: string
}>()
</script>

<template>
  <figure class="fl-diagram">
    <div v-if="name === 'contract-flow'" class="tree contract">
      <div class="node source">
        <strong>Channel contract</strong>
        <span class="syntax">defineChannel(…)</span>
        Define allowed properties and retention by class in TypeScript.
      </div>
      <div class="branches">
        <div class="node">
          <strong>Typed clients</strong>
          TypeScript, Swift, Kotlin, Dart, Go and Rust
        </div>
        <div class="node">
          <strong>HTTP validation</strong>
          CORS, rate limits and a 422 for unexpected fields
        </div>
        <div class="node">
          <strong>CI checks</strong>
          Contract changes, TTL limits and privacy rules
        </div>
        <div class="node">
          <strong>ClickHouse table</strong>
          ReplacingMergeTree with monthly partitions and a TTL
          <span class="syntax">floven push</span>
        </div>
      </div>
    </div>

    <div v-else-if="name === 'delivery'" class="pipeline">
      <div class="paths inputs">
        <div class="node">
          <strong>HTTP or outbox</strong>
          Validate the batch, then acknowledge in memory, on local disk or after a confirmed insert.
          <span class="syntax">queued · durable · written</span>
        </div>
        <div class="node">
          <strong>Kafka consumer</strong>
          Send directly to the writer, bypassing the HTTP queue.
          Commit offsets after acknowledgement.
        </div>
      </div>
      <div class="node source writer">
        <strong>BatchWriter</strong>
        Retry temporary failures with jitter, open the circuit on repeated failures and isolate bad rows.
        <span class="syntax">INSERT JSONEachRow</span>
      </div>
      <div class="paths outputs">
        <div class="node stored">
          <strong>ClickHouse</strong>
          Read with <span class="inline">FINAL</span> to count repeated keys once.
        </div>
        <div class="node failure">
          <strong>Dead-letter queue</strong>
          App, channel and failure reason only. No event body.
        </div>
      </div>
    </div>

    <div v-else class="tree apps">
      <div class="node source">
        <strong>One Floven service</strong>
        Each route selects an app with its own queue.
        <div class="route"><span class="syntax">/shop/events</span>shop</div>
        <div class="route"><span class="syntax">/reader/events</span>reader</div>
      </div>
      <div class="branches">
        <div class="node">
          <strong>Separate databases (default)</strong>
          <span class="syntax">shop_events.search</span>
          <span class="syntax">reader_events.search</span>
        </div>
        <div class="node">
          <strong>Separate tables</strong>
          <span class="syntax">analytics.shop_search</span>
          <span class="syntax">analytics.reader_search</span>
        </div>
        <div class="node stored">
          <strong>Shared table</strong>
          <span class="syntax">shared: true</span>
          <span class="syntax">analytics.all_search</span>
          <span class="syntax">ORDER BY (app_id, occurred_at, event_id)</span>
        </div>
      </div>
    </div>

    <figcaption v-if="caption">{{ caption }}</figcaption>
  </figure>
</template>

<style scoped>
.fl-diagram {
  container-type: inline-size;
  margin: 22px 0;
  --line: var(--fl-diag-arrow);
  --branch: 24px;
  --gap: 12px;
  --inset: 14px;
}
.tree, .pipeline {
  background: var(--fl-diag-bg);
  border: 1px solid var(--fl-border-subtle);
  border-radius: 14px;
  padding: clamp(12px, 3cqi, 22px);
}
.node {
  position: relative;
  min-width: 0;
  padding: 13px 16px;
  border: 1px solid var(--fl-diag-stroke);
  border-radius: 10px;
  background: var(--fl-diag-card);
  font-size: 14px;
  line-height: 1.5;
  color: var(--fl-diag-muted);
  overflow-wrap: anywhere;
}
.node strong {
  display: block;
  color: var(--fl-diag-text);
  font-weight: 640;
  font-size: 16px;
  line-height: 1.3;
  margin-bottom: 4px;
}
.syntax, .inline {
  font: 500 13px/1.55 var(--vp-font-family-mono);
  color: var(--vp-c-brand-1);
}
.syntax { display: block; margin: 3px 0; }
.syntax:last-child { margin-bottom: 0; }
.source {
  background: var(--fl-diag-card-accent);
  border-color: var(--fl-diag-stroke-accent);
}
.stored {
  background: var(--fl-diag-card-lime);
  border-color: var(--fl-diag-stroke-lime);
}
.failure {
  background: var(--fl-diag-card-amber);
  border-color: var(--fl-diag-stroke-amber);
}
.route {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0 8px;
  border-top: 1px solid var(--fl-border-strong);
  padding-top: 5px;
  margin-top: 7px;
}
figcaption {
  margin: 12px 0 0;
  color: var(--vp-c-text-2);
  font-size: 14px;
  line-height: 1.55;
}

/* The trunk spans each row and the gap, so wrapping a label cannot break a connection. */
.branches, .paths {
  display: grid;
  position: relative;
  gap: var(--gap);
  padding-left: var(--branch);
  margin-left: var(--inset);
}
.branches, .outputs { padding-top: var(--gap); }
.inputs { padding-bottom: var(--gap); }
:is(.branches, .paths) .node::before,
:is(.branches, .paths) .node::after {
  content: '';
  position: absolute;
}
:is(.branches, .paths) .node::before {
  left: calc(-1 * var(--branch) - 1px);
  top: calc(-1 * var(--gap) - 1px);
  bottom: -1px;
  width: calc(var(--branch) - 5px);
  border-left: 1px solid var(--line);
  background: linear-gradient(var(--line) 0 0) left calc(50% + var(--gap) / 2) / 100% 1px no-repeat;
}
:is(.branches, .outputs) .node:last-child::before {
  bottom: 50%;
  border-bottom: 1px solid var(--line);
  border-bottom-left-radius: 6px;
  background: none;
}
.inputs .node:first-child::before {
  top: 50%;
  border-top: 1px solid var(--line);
  border-top-left-radius: 6px;
  background: none;
}
.inputs::before {
  content: '';
  position: absolute;
  left: -4px;
  bottom: 2px;
  border-inline: 4px solid transparent;
  border-top: 6px solid var(--line);
}
.inputs::after {
  content: '';
  position: absolute;
  top: calc(100% - var(--gap));
  left: 0;
  height: var(--gap);
  border-left: 1px solid var(--line);
}
.inputs .node::after {
  left: calc(-1 * var(--branch) + 3px);
  top: calc(50% - 4px);
  border-block: 4px solid transparent;
  border-right: 6px solid var(--line);
}
:is(.branches, .outputs) .node::after {
  right: calc(100% + 3px);
  top: calc(50% - 4px);
  border-block: 4px solid transparent;
  border-left: 6px solid var(--line);
}
@container (max-width: 330px) {
  .tree, .pipeline { --branch: 18px; --inset: 9px; padding: 9px; }
  .node { padding: 12px; }
}
@container (min-width: 580px) {
  .tree {
    display: grid;
    grid-template-columns: minmax(210px, 38%) 1fr;
    align-items: center;
    --branch: 30px;
  }
  .branches { padding-top: 0; margin-left: var(--branch); }
  .branches::before {
    content: '';
    position: absolute;
    top: 50%;
    right: 100%;
    width: var(--branch);
    border-top: 1px solid var(--line);
  }
  .branches .node:first-child::before {
    top: 50%;
    border-top: 1px solid var(--line);
    border-top-left-radius: 6px;
    background: none;
  }
}

/* The two sources converge on the writer, which has two distinct outcomes. */
@container (min-width: 490px) {
  .paths {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    padding: 0;
    margin: 0;
  }
  .paths .node::before, .inputs .node::after { display: none; }
  .writer { margin: 40px auto; max-width: 75%; }
  .writer::before, .writer::after, .paths::before {
    content: '';
    position: absolute;
    left: 50%;
  }
  .writer::before, .writer::after {
    border-left: 1px solid var(--line);
    height: 21px;
  }
  .writer::before { bottom: 100%; }
  .writer::after { top: 100%; }
  .paths::before {
    width: calc(50% + var(--gap) / 2);
    left: calc(25% - var(--gap) / 4);
    height: 20px;
    border: 1px solid var(--line);
  }
  .inputs::before { top: 100%; bottom: auto; border-top: none; border-radius: 0 0 7px 7px; }
  .outputs::before { bottom: 100%; border-bottom: none; border-radius: 7px 7px 0 0; }
  .inputs::after, .outputs .node::after {
    top: auto;
    left: calc(50% - 5px);
    width: 0;
    height: 0;
    border: 5px solid transparent;
    border-top: 7px solid var(--line);
    border-bottom: none;
  }
  .inputs::after { top: calc(100% + 30px); }
  .outputs .node::after { bottom: calc(100% + 3px); }
}
</style>
