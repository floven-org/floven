<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import channel from '../../examples/product.ts?raw';
import tracker from '../../examples/tracker.ts?raw';
import config from '../../examples/floven.config.ts?raw';
import server from '../../examples/server.ts?raw';
import policy from '../../examples/policy.ts?raw';

const tabs = [
  {
    id: 'channel',
    label: 'Channel',
    file: 'product.ts',
    foot: 'Events expire after 90 days.',
    code: channel.trim(),
  },
  {
    id: 'config',
    label: 'Config',
    file: 'floven.config.ts',
    foot: 'Run floven push to create and verify the ClickHouse table.',
    code: config.trim(),
  },
  {
    id: 'http',
    label: 'Server',
    file: 'server.ts',
    foot: 'Rejects unexpected fields with 422 before anything is queued.',
    code: server.trim(),
  },
  {
    id: 'tracker',
    label: 'Tracker',
    file: 'tracker.ts',
    foot: 'Autocompletes event names and rejects unknown keys at compile time.',
    code: tracker.trim(),
  },
  {
    id: 'schema',
    label: 'CI policy',
    file: 'policy.ts',
    foot: 'CI accepts 90 days. A 365-day TTL exceeds the 180-day limit.',
    code: policy.trim(),
  },
] as const;

const active = ref<(typeof tabs)[number]['id']>('channel');
const copied = ref(false);
watch(active, () => { copied.value = false; });

const currentTab = computed(() => tabs.find((t) => t.id === active.value) ?? tabs[0]);

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function highlightTs(source: string): string {
  const tokenRe = /(\/\/[^\n]*|'[^']*'|\b(?:import|from|export|const|await|return|true|false|default)\b|\b(?:defineConfig|defineChannel|createFloven|track|tracker|boolean|enum|defaultPrivacySchemaPolicy|verifyMigrations|prop)\b)/g;
  let out = '';
  let last = 0;
  for (const match of source.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > last) out += escapeHtml(source.slice(last, idx));
    const tok = match[0];
    let cls = 'tok-fn';
    if (tok.startsWith('//')) cls = 'tok-cm';
    else if (tok.startsWith("'")) cls = 'tok-str';
    else if (/^(import|from|export|const|await|return|true|false|default)$/.test(tok)) cls = 'tok-kw';
    out += `<span class="${cls}">${escapeHtml(tok)}</span>`;
    last = idx + tok.length;
  }
  if (last < source.length) out += escapeHtml(source.slice(last));
  return out;
}

const highlighted = computed(() => currentTab.value.code.split('\n').map(line => ({
  indent: line.length - line.trimStart().length,
  html: highlightTs(line),
})));

async function copyCode() {
  try {
    await navigator.clipboard.writeText(currentTab.value.code);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1600);
  } catch {
    copied.value = false;
  }
}
</script>

<template>
  <div class="fl-hero-code">
    <div class="fl-hero-bar">
      <label class="fl-picker">
        <select v-model="active" aria-label="Code example">
          <option v-for="tab in tabs" :key="tab.id" :value="tab.id">{{ tab.label }} — {{ tab.file }}</option>
        </select>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" />
        </svg>
      </label>
      <div class="fl-tabs" role="group" aria-label="Code example">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          :aria-pressed="active === tab.id"
          :class="['fl-tab', { active: active === tab.id }]"
          @click="active = tab.id"
        >
          {{ tab.label }}
        </button>
      </div>
      <button type="button" class="fl-copy" @click="copyCode" aria-live="polite">
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35">
          <rect x="5.5" y="5.5" width="8.5" height="9" rx="1.5" />
          <path d="M3.5 10H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h5.5A1.5 1.5 0 0 1 10 3v.5" />
        </svg>
        {{ copied ? 'Copied' : 'Copy' }}
      </button>
    </div>
    <pre :key="active" class="fl-pre" tabindex="0" :aria-label="currentTab.file"><code><span
      v-for="(line, index) in highlighted" :key="index"
      class="fl-line" :style="{ '--indent': line.indent }" v-html="line.html"
    /></code></pre>
    <div class="fl-foot">{{ currentTab.foot }}</div>
  </div>
</template>

<style scoped>
.fl-hero-code {
  position: relative;
  container-type: inline-size;
  width: 100%;

  border-radius: 14px;
  overflow: hidden;

  background: #0f1419;
  color: #e6edf3;
  box-shadow: 0 12px 28px -14px rgb(15 30 25 / 32%);
  text-align: left;
}
.fl-hero-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 10px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(255, 255, 255, 0.02);
}
.fl-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-wrap: nowrap;
  overflow-x: auto;
}
.fl-tab {
  font-size: 13px;
  font-weight: 500;
  padding: 6px 9px;
  min-height: 38px;
  border-radius: 7px;
  border: 0;
  background: transparent;
  color: #9ca5b7;
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.12s ease, background 0.12s ease;
}
.fl-tab:hover {
  color: #e6edf3;
}
.fl-tab.active {
  background: rgba(52, 211, 153, 0.16);
  color: #34d399;
}
.fl-copy {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 38px;
  font-size: 13px;
  font-weight: 500;
  padding: 4px 9px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: #cbd5e1;
  cursor: pointer;
  flex-shrink: 0;
  transition: border-color 0.12s ease, color 0.12s ease;
}
.fl-copy:hover {
  background: rgba(255, 255, 255, 0.08);
  color: #ffffff;
}
.fl-pre {
  margin: 0;
  padding: 18px;
  height: 304px;
  overflow: auto;
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  line-height: 1.62;
  box-sizing: border-box;
}
.fl-foot {
  min-height: 44px;
  display: flex;
  align-items: center;
  padding: 7px 18px;
  font-size: 13px;
  line-height: 1.45;
  color: #9ca5b7;
  white-space: normal;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(255, 255, 255, 0.02);
  box-sizing: border-box;
}
.fl-line {
  display: block;
  min-height: 1lh;
  white-space: pre-wrap;
  padding-left: calc((var(--indent) + 2) * 1ch);
  text-indent: calc((var(--indent) + 2) * -1ch);
  overflow-wrap: anywhere;
}
.fl-picker { display: none; }
@container (max-width: 490px) {
  .fl-tabs { display: none; }
  .fl-picker {
    display: flex;
    align-items: center;
    position: relative;
    min-width: 0;
    color: #68e3a7;
  }
  .fl-picker select {
    appearance: none;
    background: transparent;
    border: 0;
    min-width: 0;
    height: 44px;
    padding-inline: 4px 24px;
    color: inherit;
    cursor: pointer;
    font: 550 14px var(--vp-font-family-base);
  }
  .fl-picker svg { position: absolute; right: 4px; pointer-events: none; }
  .fl-picker option { background: #0f1419; color: #e6edf3; }
  .fl-copy { min-height: 44px; padding-inline: 5px; }
  .fl-pre { padding: 14px; line-height: 1.55; }
  .fl-foot { padding: 10px 14px; }
}
@media (max-width: 959px) {
  .fl-pre { height: auto; }
  .fl-tab, .fl-copy { min-height: 44px; }
}
:deep(.tok-kw) { color: #93c5fd; }
:deep(.tok-fn) { color: #34d399; }
:deep(.tok-str) { color: #fde68a; }
:deep(.tok-cm) { color: #6e7789; }
</style>
