<script setup lang="ts">
defineProps<{
  name: 'contract-flow' | 'delivery' | 'apps'
  caption?: string
}>()
</script>

<template>
  <figure class="fl-diagram">
    <!-- 1. One contract from track() to TTL -->
    <svg
      v-if="name === 'contract-flow'"
      viewBox="0 0 880 226"
      role="img"
      aria-label="One Floven channel contract powers the typed tracker, HTTP validation, ClickHouse DDL, and CI guardrails"
      class="fl-diagram__svg"
    >
      <defs>
        <marker id="fl-arr-1" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--fl-diag-arrow)" />
        </marker>
      </defs>

      <!-- Source: Channel Contract -->
      <g transform="translate(20, 46)">
        <rect width="208" height="134" rx="12" fill="var(--fl-diag-card-accent)" stroke="var(--fl-diag-stroke-accent)" stroke-width="1.5" />
        <rect x="14" y="14" width="92" height="20" rx="10" fill="var(--fl-diag-pill-bg)" />
        <text x="60" y="28" text-anchor="middle" class="d-pill">ONE TS FILE</text>
        <text x="14" y="58" class="d-title">Channel Contract</text>
        <text x="14" y="78" class="d-body">Allowlisted properties +</text>
        <text x="14" y="94" class="d-body">retention TTL per class.</text>
        <text x="14" y="118" class="d-code">defineChannel(...)</text>
      </g>

      <!-- Fan-out connectors -->
      <path d="M 228 113 L 266 113 L 266 44 L 300 44" fill="none" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-1)" />
      <path d="M 228 113 L 300 113" fill="none" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-1)" />
      <path d="M 228 113 L 266 113 L 266 182 L 300 182" fill="none" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-1)" />

      <!-- Middle column: 3 runtime/CI layers -->
      <g transform="translate(306, 16)">
        <rect width="252" height="56" rx="10" fill="var(--fl-diag-card)" stroke="var(--fl-diag-stroke)" />
        <text x="14" y="23" class="d-title-sm">Typed Clients</text>
        <text x="14" y="42" class="d-sub">TS tracker · Swift · Kotlin · Dart</text>
      </g>

      <g transform="translate(306, 85)">
        <rect width="252" height="56" rx="10" fill="var(--fl-diag-card-blue)" stroke="var(--fl-diag-stroke-blue)" />
        <text x="14" y="23" class="d-title-sm">HTTP Ingress</text>
        <text x="14" y="42" class="d-sub">CORS · rate limit · 422 on extra fields</text>
      </g>

      <g transform="translate(306, 154)">
        <rect width="252" height="56" rx="10" fill="var(--fl-diag-card-amber)" stroke="var(--fl-diag-stroke-amber)" />
        <text x="14" y="23" class="d-title-sm">CI Guardrails</text>
        <text x="14" y="42" class="d-sub">PR contract diff · TTL ceiling · PII block</text>
      </g>

      <!-- Right connectors to ClickHouse -->
      <line x1="558" y1="113" x2="614" y2="113" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-1)" />
      <text x="586" y="104" text-anchor="middle" class="d-edge">batch</text>

      <!-- Destination: ClickHouse -->
      <g transform="translate(620, 46)">
        <rect width="240" height="134" rx="12" fill="var(--fl-diag-card)" stroke="var(--fl-diag-stroke)" stroke-width="1.5" />
        <rect x="14" y="14" width="114" height="20" rx="10" fill="var(--fl-diag-pill-bg)" />
        <text x="71" y="28" text-anchor="middle" class="d-pill">YOUR CLICKHOUSE</text>
        <text x="14" y="58" class="d-title">Plain Event Table</text>
        <text x="14" y="78" class="d-body">ReplacingMergeTree(received_at)</text>
        <text x="14" y="94" class="d-body">Monthly partition + bounded TTL</text>
        <text x="14" y="118" class="d-code">floven push / migrate</text>
      </g>
    </svg>

    <!-- 2. Two-layer Delivery Pipeline -->
    <svg
      v-else-if="name === 'delivery'"
      viewBox="0 0 880 236"
      role="img"
      aria-label="Floven delivery pipeline from HTTP or Kafka through BatchWriter to ClickHouse and payload-free DLQ"
      class="fl-diagram__svg"
    >
      <defs>
        <marker id="fl-arr-2" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--fl-diag-arrow)" />
        </marker>
      </defs>

      <!-- Step 1: Ingress -->
      <g transform="translate(20, 26)">
        <rect width="175" height="118" rx="12" fill="var(--fl-diag-card)" stroke="var(--fl-diag-stroke)" />
        <text x="14" y="26" class="d-eyebrow">INGRESS</text>
        <text x="14" y="48" class="d-title-sm">HTTP / Outbox</text>
        <text x="14" y="68" class="d-body">Validate contract &amp;</text>
        <text x="14" y="84" class="d-body">add server metadata.</text>
        <text x="14" y="106" class="d-code">422 / 429 / 202 / 200</text>
      </g>

      <line x1="195" y1="85" x2="225" y2="85" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-2)" />

      <!-- Step 2: BufferedIngest -->
      <g transform="translate(231, 26)">
        <rect width="192" height="118" rx="12" fill="var(--fl-diag-card-blue)" stroke="var(--fl-diag-stroke-blue)" />
        <text x="14" y="26" class="d-eyebrow">LAYER 1 · PUSH QUEUE</text>
        <text x="14" y="48" class="d-title-sm">BufferedIngest</text>
        <text x="14" y="68" class="d-body">Bounded memory queue,</text>
        <text x="14" y="84" class="d-body">503 backpressure, drain.</text>
        <text x="14" y="106" class="d-code">per-(app, channel)</text>
      </g>

      <line x1="423" y1="85" x2="453" y2="85" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-2)" />

      <!-- Step 3: BatchWriter -->
      <g transform="translate(459, 26)">
        <rect width="206" height="118" rx="12" fill="var(--fl-diag-card-accent)" stroke="var(--fl-diag-stroke-accent)" />
        <text x="14" y="26" class="d-eyebrow">LAYER 2 · DURABLE WRITE</text>
        <text x="14" y="48" class="d-title-sm">BatchWriter</text>
        <text x="14" y="68" class="d-body">5xx retry + jitter + circuit</text>
        <text x="14" y="84" class="d-body">breaker; row-error split.</text>
        <text x="14" y="106" class="d-code">INSERT JSONEachRow</text>
      </g>

      <line x1="665" y1="85" x2="695" y2="85" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-2)" />

      <!-- Step 4: ClickHouse -->
      <g transform="translate(701, 26)">
        <rect width="159" height="118" rx="12" fill="var(--fl-diag-card)" stroke="var(--fl-diag-stroke)" />
        <text x="14" y="26" class="d-eyebrow">STORAGE</text>
        <text x="14" y="48" class="d-title-sm">ClickHouse</text>
        <text x="14" y="68" class="d-body">Query-time dedup via</text>
        <text x="14" y="84" class="d-body">ReplacingMergeTree.</text>
        <text x="14" y="106" class="d-code">SELECT ... FINAL</text>
      </g>

      <!-- Bottom branch: Kafka direct + DLQ -->
      <g transform="translate(231, 168)">
        <rect width="192" height="50" rx="10" fill="var(--fl-diag-card)" stroke="var(--fl-diag-stroke)" stroke-dasharray="4 3" />
        <text x="14" y="21" class="d-title-sm">Kafka Consumer (pull)</text>
        <text x="14" y="39" class="d-sub">Writes directly, commits after ack</text>
      </g>
      <path d="M 423 193 L 496 193 L 496 149" fill="none" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-2)" />

      <path d="M 590 144 L 590 193 L 695 193" fill="none" stroke="var(--fl-diag-stroke-amber)" stroke-width="1.5" marker-end="url(#fl-arr-2)" />
      <text x="642" y="184" text-anchor="middle" class="d-edge">poison / lost</text>

      <g transform="translate(701, 168)">
        <rect width="159" height="50" rx="10" fill="var(--fl-diag-card-amber)" stroke="var(--fl-diag-stroke-amber)" />
        <text x="14" y="21" class="d-title-sm">Payload-free DLQ</text>
        <text x="14" y="39" class="d-sub">Reason + app + channel</text>
      </g>
    </svg>

    <!-- 3. Multi-app Routing & Storage Layouts -->
    <svg
      v-else-if="name === 'apps'"
      viewBox="0 0 880 230"
      role="img"
      aria-label="Multi-app Floven service routing into separate databases, separate tables, or a shared table with app_id"
      class="fl-diagram__svg"
    >
      <defs>
        <marker id="fl-arr-3" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--fl-diag-arrow)" />
        </marker>
      </defs>

      <!-- Left: Single Service -->
      <g transform="translate(20, 32)">
        <rect width="230" height="166" rx="12" fill="var(--fl-diag-card)" stroke="var(--fl-diag-stroke)" />
        <text x="16" y="26" class="d-eyebrow">ONE FLOVEN SERVICE</text>
        <text x="16" y="48" class="d-title-sm">Route resolves App</text>

        <rect x="16" y="64" width="198" height="38" rx="8" fill="var(--fl-diag-card-accent)" stroke="var(--fl-diag-stroke-accent)" />
        <text x="28" y="80" class="d-code">/shop/events</text>
        <text x="28" y="95" class="d-sub">app: shop · queue isolated</text>

        <rect x="16" y="112" width="198" height="38" rx="8" fill="var(--fl-diag-card-blue)" stroke="var(--fl-diag-stroke-blue)" />
        <text x="28" y="128" class="d-code">/reader/events</text>
        <text x="28" y="143" class="d-sub">app: reader · queue isolated</text>
      </g>

      <!-- 3 storage options on the right -->
      <line x1="250" y1="115" x2="294" y2="115" stroke="var(--fl-diag-arrow)" stroke-width="1.5" marker-end="url(#fl-arr-3)" />
      <text x="272" y="106" text-anchor="middle" class="d-edge">choose</text>

      <g transform="translate(300, 16)">
        <rect width="560" height="58" rx="10" fill="var(--fl-diag-card)" stroke="var(--fl-diag-stroke)" />
        <text x="16" y="25" class="d-title-sm">1. Separate databases (default)</text>
        <text x="16" y="44" class="d-code">shop_events.search   ·   reader_events.search</text>
      </g>

      <g transform="translate(300, 86)">
        <rect width="560" height="58" rx="10" fill="var(--fl-diag-card)" stroke="var(--fl-diag-stroke)" />
        <text x="16" y="25" class="d-title-sm">2. Separate tables in one database</text>
        <text x="16" y="44" class="d-code">analytics.shop_search   ·   analytics.reader_search</text>
      </g>

      <g transform="translate(300, 156)">
        <rect width="560" height="58" rx="10" fill="var(--fl-diag-card-amber)" stroke="var(--fl-diag-stroke-amber)" />
        <text x="16" y="25" class="d-title-sm">3. Explicit shared table (shared: true)</text>
        <text x="16" y="44" class="d-code">analytics.all_search  —  ORDER BY (app_id, occurred_at, event_id)</text>
      </g>
    </svg>

    <figcaption v-if="caption" class="fl-diagram__caption">{{ caption }}</figcaption>
  </figure>
</template>

<style scoped>
.fl-diagram {
  margin: 24px 0;
  padding: 18px;
  border-radius: 14px;
  background: var(--fl-diag-bg);
  border: 1px solid var(--fl-border-subtle);
}

.fl-diagram__svg {
  display: block;
  width: 100%;
  height: auto;
}

.fl-diagram__caption {
  margin-top: 10px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--vp-c-text-3);
  text-align: center;
}

.d-eyebrow {
  font-size: 9.5px;
  font-weight: 650;
  letter-spacing: 0.08em;
  fill: var(--fl-diag-muted);
}

.d-pill {
  font-size: 9.5px;
  font-weight: 650;
  letter-spacing: 0.05em;
  fill: var(--fl-diag-pill-text);
}

.d-title {
  font-size: 15px;
  font-weight: 650;
  fill: var(--fl-diag-text);
}

.d-title-sm {
  font-size: 13px;
  font-weight: 600;
  fill: var(--fl-diag-text);
}

.d-body {
  font-size: 11.5px;
  fill: var(--fl-diag-muted);
}

.d-sub {
  font-size: 11px;
  font-weight: 500;
  fill: var(--fl-diag-muted);
}

.d-code {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 550;
  fill: var(--vp-c-brand-1);
}

.d-edge {
  font-size: 10.5px;
  font-weight: 500;
  fill: var(--fl-diag-muted);
}
</style>
