<script setup lang="ts">
import { computed, ref } from 'vue';

import channel from '../../examples/product.ts?raw';
import tracker from '../../examples/tracker.ts?raw';
import config from '../../examples/floven.config.ts?raw';
import server from '../../examples/server.ts?raw';
import policy from '../../examples/policy.ts?raw';

const tabs = [
  {
    id: 'channel',
    label: 'Channel',
    foot: 'Allowlisted feature and plan enums with a 90-day TTL.',
    code: channel.trim(),
  },
  {
    id: 'config',
    label: 'Config',
    foot: 'Run floven push to create and verify the ClickHouse table.',
    code: config.trim(),
  },
  {
    id: 'http',
    label: 'Server',
    foot: 'Rejects unexpected fields with 422 before anything is queued.',
    code: server.trim(),
  },
  {
    id: 'tracker',
    label: 'Tracker',
    foot: 'Autocompletes event names and rejects unknown keys at compile time.',
    code: tracker.trim(),
  },
  {
    id: 'schema',
    label: 'CI policy',
    foot: '90d passes; raising TTL to 365d fails the 180d ceiling in CI.',
    code: policy.trim(),
  },
] as const;

const active = ref<(typeof tabs)[number]['id']>('channel');
const copied = ref(false);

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

const highlighted = computed(() => highlightTs(currentTab.value.code));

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
      <div class="fl-tabs" role="tablist">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          role="tab"
          :aria-selected="active === tab.id"
          :class="['fl-tab', { active: active === tab.id }]"
          @click="active = tab.id"
        >
          {{ tab.label }}
        </button>
      </div>
      <button type="button" class="fl-copy" @click="copyCode">
        {{ copied ? 'Copied' : 'Copy' }}
      </button>
    </div>
    <pre class="fl-pre"><code v-html="highlighted" /></pre>
    <div class="fl-foot">{{ currentTab.foot }}</div>
  </div>
</template>

<style scoped>
.fl-hero-code {
  position: relative;
  z-index: 20;
  width: 100%;
  max-width: 540px;
  border-radius: 14px;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: #0f1419;
  color: #e6edf3;
  box-shadow: 0 20px 44px -20px rgba(0, 0, 0, 0.55);
  text-align: left;
}
.fl-hero-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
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
  font-size: 12px;
  font-weight: 500;
  padding: 5px 9px;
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
  font-size: 11px;
  font-weight: 500;
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: transparent;
  color: #cbd5e1;
  cursor: pointer;
  flex-shrink: 0;
  transition: border-color 0.12s ease, color 0.12s ease;
}
.fl-copy:hover {
  border-color: rgba(255, 255, 255, 0.25);
  color: #ffffff;
}
.fl-pre {
  margin: 0;
  padding: 18px 18px;
  height: 312px;
  overflow: auto;
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
  line-height: 1.62;
  box-sizing: border-box;
}
.fl-foot {
  height: 44px;
  display: flex;
  align-items: center;
  padding: 0 18px;
  font-size: 12px;
  line-height: 1.4;
  color: #9ca5b7;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(255, 255, 255, 0.02);
  box-sizing: border-box;
}
:deep(.tok-kw) { color: #93c5fd; }
:deep(.tok-fn) { color: #34d399; }
:deep(.tok-str) { color: #fde68a; }
:deep(.tok-cm) { color: #6e7789; }
</style>
