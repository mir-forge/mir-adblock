<template>
  <div class="ma-root">
    <header class="ma-bar">
      <span class="ma-brand">🛡 {{ t('title') }}</span>
      <button class="ma-btn" type="button" :disabled="busy" @click="refresh">
        {{ busy ? t('refreshing') : t('refresh') }}
      </button>
      <span class="ma-hint">{{ headerHint }}</span>
    </header>

    <div class="ma-body">
      <div class="ma-inner">
        <!-- MIR too old / hook missing -->
        <div v-if="!state.supported" class="ma-banner">
          <div class="ma-banner-title">{{ t('unsupported') }}</div>
          <div class="ma-banner-text">{{ t('unsupportedHint') }}</div>
        </div>

        <!-- counters -->
        <section class="ma-stats">
          <div class="ma-stat">
            <span class="ma-stat-num">{{ formatNumber(state.stats.today) }}</span>
            <span class="ma-stat-label">{{ t('today') }}</span>
          </div>
          <div class="ma-stat">
            <span class="ma-stat-num">{{ formatNumber(state.stats.total) }}</span>
            <span class="ma-stat-label">{{ t('total') }}</span>
          </div>
          <div class="ma-stat">
            <span class="ma-stat-num">{{ formatNumber(ruleTotal) }}</span>
            <span class="ma-stat-label">{{ t('rules') }}</span>
          </div>
        </section>

        <p class="ma-line">
          <span>{{ engineKindText }}</span>
          <span class="ma-dim"> · </span>
          <span>{{ updatedText }}</span>
        </p>
        <p v-if="engine.builtin" class="ma-line ma-dim">{{ t('builtinHint') }}</p>
        <p v-if="engine.lastError" class="ma-line ma-error">{{ t('lastErrorLine', { error: engine.lastError }) }}</p>

        <!-- switch -->
        <section class="ma-section">
          <h3 class="ma-h">{{ t('enabledSection') }}</h3>
          <label class="ma-check-row">
            <input
              class="ma-check"
              type="checkbox"
              :checked="state.enabled"
              :disabled="!state.supported || toggling"
              @change="toggleEnabled($event.target.checked)"
            />
            <span class="ma-check-main">
              <span class="ma-check-title">{{ t('enableLabel') }}</span>
              <span class="ma-check-desc">{{ t('enableDesc') }}</span>
            </span>
            <span class="ma-row-state" :class="{ on: state.enabled }">{{ state.enabled ? t('on') : t('off') }}</span>
          </label>
        </section>

        <!-- filter lists -->
        <section class="ma-section">
          <h3 class="ma-h">{{ t('sourcesSection') }}</h3>
          <ul class="ma-list">
            <li v-for="s in builtinSources" :key="s.id" class="ma-row">
              <label class="ma-check-row ma-check-row-inline">
                <input
                  class="ma-check"
                  type="checkbox"
                  :checked="s.enabled"
                  :disabled="!state.supported || pendingSource === s.id"
                  @change="toggleSource(s, $event.target.checked)"
                />
                <span class="ma-check-main">
                  <span class="ma-check-title">{{ s.name }}</span>
                  <span class="ma-check-desc">{{ s.desc }}</span>
                </span>
              </label>
              <span class="ma-row-state" :class="{ err: Boolean(s.error) }">{{ sourceStateText(s) }}</span>
            </li>
            <li v-for="s in customSources" :key="s.id" class="ma-row">
              <label class="ma-check-row ma-check-row-inline">
                <input
                  class="ma-check"
                  type="checkbox"
                  :checked="s.enabled"
                  :disabled="!state.supported || pendingSource === s.id"
                  @change="toggleSource(s, $event.target.checked)"
                />
                <span class="ma-check-main">
                  <span class="ma-check-title">{{ s.name }}</span>
                  <span class="ma-check-desc ma-row-url">{{ s.host || s.url }}</span>
                </span>
              </label>
              <span class="ma-row-state" :class="{ err: Boolean(s.error) }">{{ sourceStateText(s) }}</span>
              <button
                class="ma-link ma-danger"
                type="button"
                :disabled="pendingSource === s.id"
                @click="removeSource(s)"
              >
                {{ t('remove') }}
              </button>
            </li>
          </ul>
          <div class="ma-add">
            <input
              v-model="draftSourceUrl"
              class="ma-field"
              type="text"
              :placeholder="t('sourceAddPlaceholder')"
              @keydown.enter="addSource"
            />
            <button
              class="ma-btn"
              type="button"
              :disabled="!draftSourceUrl.trim() || addingSource"
              @click="addSource"
            >
              {{ t('sourceAdd') }}
            </button>
          </div>
        </section>

        <!-- custom rules -->
        <section class="ma-section">
          <h3 class="ma-h">{{ t('customRulesSection') }}</h3>
          <textarea
            v-model="draftRules"
            class="ma-area"
            rows="6"
            spellcheck="false"
            :disabled="savingRules"
            :placeholder="t('customRulesPlaceholder')"
            @input="onRulesInput"
          ></textarea>
          <div class="ma-actions">
            <label class="ma-temp">
              <input
                v-model="draftRulesEnabled"
                class="ma-check"
                type="checkbox"
                :disabled="savingRules"
                @change="onRulesInput"
              />
              <span>{{ t('customRulesEnable') }}</span>
            </label>
            <button class="ma-btn" type="button" :disabled="savingRules" @click="saveRules">
              {{ savingRules ? t('customRulesSaving') : t('customRulesSave') }}
            </button>
          </div>
          <p class="ma-line ma-dim">{{ t('customRulesHint') }}</p>
          <p class="ma-line">{{ customRulesStatsText }}</p>
        </section>

        <!-- allowlist -->
        <section class="ma-section">
          <h3 class="ma-h">{{ t('whitelistSection') }}</h3>
          <div class="ma-add">
            <input
              v-model="draftHost"
              class="ma-field"
              type="text"
              :placeholder="t('whitelistPlaceholder')"
              @keydown.enter="addHost"
            />
            <label class="ma-temp">
              <input v-model="draftTemporary" class="ma-check" type="checkbox" />
              <span>{{ t('temporary') }}</span>
            </label>
            <button class="ma-btn" type="button" :disabled="!draftHost.trim() || adding" @click="addHost">
              {{ t('add') }}
            </button>
          </div>
          <ul class="ma-list">
            <li v-for="w in state.whitelist" :key="w.host + (w.temporary ? ':t' : ':p')" class="ma-row">
              <span class="ma-row-main">
                <span class="ma-host">{{ w.host }}</span>
                <span v-if="w.temporary" class="ma-tag">{{ t('temporary') }}</span>
              </span>
              <button class="ma-link ma-danger" type="button" @click="removeHost(w.host)">{{ t('remove') }}</button>
            </li>
            <li v-if="!state.whitelist.length" class="ma-empty">{{ t('emptyWhitelist') }}</li>
          </ul>
          <button v-if="hasTemporary" class="ma-link ma-link-row" type="button" @click="clearTemporary">
            {{ t('clearTemp') }}
          </button>
        </section>

        <!-- engine -->
        <section class="ma-section">
          <h3 class="ma-h">{{ t('engineSection') }}</h3>
          <ul class="ma-kv">
            <li>
              <span class="ma-k">{{ t('status') }}</span>
              <span class="ma-v">{{ engine.ready ? t('engineReady') : t('engineNotReady') }} · {{ engineKindText }}</span>
            </li>
            <li>
              <span class="ma-k">{{ t('rules') }}</span>
              <span class="ma-v">{{ ruleCountText }}</span>
            </li>
            <li>
              <span class="ma-k">{{ t('updatedAt') }}</span>
              <span class="ma-v">{{ updatedText }}</span>
            </li>
            <li>
              <span class="ma-k">{{ t('lastAttempt') }}</span>
              <span class="ma-v">{{ formatTime(engine.lastAttemptAt) }}</span>
            </li>
            <li v-if="proxy">
              <span class="ma-k">proxy</span>
              <span class="ma-v">{{ proxyLine }}</span>
            </li>
            <li v-if="hookStats">
              <span class="ma-k">hook</span>
              <span class="ma-v">{{ hookLine }}</span>
            </li>
          </ul>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { invoke, notify, onChanged, getPluginContext } from '../api';
import { t } from '../i18n';

const state = reactive({
  supported: false,
  enabled: true,
  stats: { today: 0, total: 0 },
  whitelist: [],
  sources: [],
  customRules: { enabled: false, lines: 0, effective: 0, skipped: 0, text: '' },
  engine: {
    ready: false,
    builtin: true,
    ruleCount: { total: 0, networkFilters: 0, cosmeticFilters: 0 },
    updatedAt: null,
    lastAttemptAt: null,
    lastError: null,
    refreshing: false
  },
  proxy: null,
  hookStats: null
});

const busy = ref(false);
const toggling = ref(false);
const adding = ref(false);
const addingSource = ref(false);
const savingRules = ref(false);
const rulesDirty = ref(false);
const pendingSource = ref(null);
const draftHost = ref('');
const draftTemporary = ref(false);
const draftSourceUrl = ref('');
const draftRules = ref('');
const draftRulesEnabled = ref(false);

let offChanged = null;
let refreshTimer = null;

/** Polling is only useful while the panel is actually on screen (MIR may prewarm it hidden). */
function isPanelVisible() {
  if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') {
    return false;
  }
  try {
    const panels = getPluginContext()?.panels;
    if (panels && typeof panels.getActiveGlobalId === 'function') {
      return panels.getActiveGlobalId() === 'mir-adblock';
    }
  } catch {
    // ignore
  }
  return true;
}

const engine = computed(() => state.engine || {});
const builtinSources = computed(() => (state.sources || []).filter((s) => !s.custom));
const customSources = computed(() => (state.sources || []).filter((s) => s.custom));
const customRulesStatsText = computed(() => {
  const cr = state.customRules || {};
  const base = t('customRulesStats', {
    effective: formatNumber(cr.effective || 0),
    skipped: formatNumber(cr.skipped || 0)
  });
  return cr.enabled ? base : `${t('customRulesDisabled')} · ${base}`;
});
const ruleTotal = computed(() => Number(engine.value?.ruleCount?.total) || 0);
const hasTemporary = computed(() => (state.whitelist || []).some((w) => w.temporary));

const engineKindText = computed(() => (engine.value?.builtin ? t('engineBuiltin') : t('engineFull')));

const ruleCountText = computed(() =>
  t('ruleCountLine', {
    total: formatNumber(ruleTotal.value),
    network: formatNumber(engine.value?.ruleCount?.networkFilters)
  })
);

const headerHint = computed(() => {
  if (!state.supported) return t('unsupported');
  if (!state.enabled) return t('off');
  if (engine.value?.refreshing) return t('refreshing');
  return t('hookLine', {
    evaluated: formatNumber(state.hookStats?.evaluated || 0),
    blocked: formatNumber(state.hookStats?.blockedByThisPlugin || state.stats.total || 0)
  });
});

const updatedText = computed(() => {
  const ts = engine.value?.updatedAt;
  return ts ? formatTime(ts) : t('never');
});

const proxyLine = computed(() => {
  const mode = state.proxy?.mode || 'system';
  const label = mode === 'custom' ? t('proxyCustom') : mode === 'direct' ? t('proxyDirect') : t('proxySystem');
  return t('proxyLine', { mode: label });
});

const hookLine = computed(() =>
  t('hookLine', {
    evaluated: formatNumber(state.hookStats?.evaluated || 0),
    blocked: formatNumber(state.hookStats?.blockedByThisPlugin || 0)
  })
);

function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  try {
    return n.toLocaleString('en-US');
  } catch {
    return String(n);
  }
}

function formatTime(ts) {
  const n = Number(ts);
  if (!n) return '—';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (v) => String(v).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function sourceStateText(source) {
  if (source.error) return t('sourceErrorText', { error: source.error });
  if (!source.enabled) return t('disabledSource');
  if (!source.fetchedAt) return t('notFetched');
  return `${t('fetched')} · ${formatTime(source.fetchedAt)}`;
}

function applyState(next) {
  if (!next || typeof next !== 'object') return;
  state.supported = Boolean(next.supported);
  state.enabled = next.enabled !== false;
  state.stats = next.stats || { today: 0, total: 0 };
  state.whitelist = Array.isArray(next.whitelist) ? next.whitelist : [];
  state.sources = Array.isArray(next.sources) ? next.sources : [];
  state.customRules = next.customRules && typeof next.customRules === 'object'
    ? next.customRules
    : { enabled: false, lines: 0, effective: 0, skipped: 0, text: '' };
  // Never clobber what the user is typing: only sync the drafts while they are untouched.
  if (!rulesDirty.value) {
    draftRules.value = state.customRules.text || '';
    draftRulesEnabled.value = state.customRules.enabled === true;
  }
  if (next.engine) state.engine = next.engine;
  state.proxy = next.proxy || null;
  state.hookStats = next.hookStats || null;
}

async function load() {
  try {
    applyState(await invoke('adblock:state'));
  } catch (err) {
    notify(err?.message || 'adblock:state failed', 'error');
  }
}

async function refresh() {
  if (busy.value) return;
  busy.value = true;
  try {
    const res = await invoke('adblock:refresh');
    if (res?.state) applyState(res.state);
    if (res?.error) notify(res.error, 'error');
  } catch (err) {
    notify(err?.message || 'adblock:refresh failed', 'error');
  } finally {
    busy.value = false;
  }
}

async function toggleEnabled(enabled) {
  if (toggling.value) return;
  toggling.value = true;
  try {
    applyState(await invoke('adblock:enabled', { enabled: Boolean(enabled) }));
  } catch (err) {
    notify(err?.message || 'adblock:enabled failed', 'error');
  } finally {
    toggling.value = false;
  }
}

async function toggleSource(source, enabled) {
  if (pendingSource.value) return;
  pendingSource.value = source.id;
  try {
    applyState(await invoke('adblock:source:set', { id: source.id, enabled: Boolean(enabled) }));
  } catch (err) {
    notify(err?.message || 'adblock:source:set failed', 'error');
  } finally {
    pendingSource.value = null;
  }
}

async function addHost() {
  const host = draftHost.value.trim();
  if (!host || adding.value) return;
  adding.value = true;
  try {
    const res = await invoke('adblock:whitelist:add', { host, temporary: draftTemporary.value });
    if (res?.state) applyState(res.state);
    if (res?.added) {
      draftHost.value = '';
      notify(t('whitelistAdded', { host: res.host }), 'success');
    } else if (res?.host) {
      notify(t('whitelistExists', { host: res.host }), 'info');
    }
  } catch (err) {
    const message = err?.message === 'invalid-host' ? t('invalidHost') : err?.message || 'adblock:whitelist:add failed';
    notify(message, 'error');
  } finally {
    adding.value = false;
  }
}

async function removeHost(host) {
  try {
    const res = await invoke('adblock:whitelist:remove', host);
    if (res?.state) applyState(res.state);
  } catch (err) {
    notify(err?.message || 'adblock:whitelist:remove failed', 'error');
  }
}

/** Map main-process error codes to readable text. */
function sourceErrorText(err) {
  const code = err?.message || '';
  if (code === 'invalid-url') return t('invalidUrl');
  if (code === 'duplicate-url') return t('duplicateUrl');
  if (code === 'too-many-sources') return t('tooManySources', { max: 20 });
  return code || 'adblock:source:add failed';
}

async function addSource() {
  const url = draftSourceUrl.value.trim();
  if (!url || addingSource.value) return;
  addingSource.value = true;
  try {
    const res = await invoke('adblock:source:add', { url });
    if (res?.state) applyState(res.state);
    if (res?.added) {
      draftSourceUrl.value = '';
      const added = (res.state?.sources || []).find((s) => s.id === res.id);
      const label = added?.name || url;
      if (res.error) notify(t('sourceAddedFailed', { name: label, error: res.error }), 'error');
      else notify(t('sourceAdded', { name: label }), 'success');
    }
  } catch (err) {
    notify(sourceErrorText(err), 'error');
  } finally {
    addingSource.value = false;
  }
}

async function removeSource(source) {
  if (pendingSource.value) return;
  pendingSource.value = source.id;
  try {
    const res = await invoke('adblock:source:remove', { id: source.id });
    if (res?.state) applyState(res.state);
    if (res?.removed) notify(t('sourceRemoved'), 'info');
  } catch (err) {
    notify(err?.message || 'adblock:source:remove failed', 'error');
  } finally {
    pendingSource.value = null;
  }
}

function onRulesInput() {
  rulesDirty.value = true;
}

async function saveRules() {
  if (savingRules.value) return;
  savingRules.value = true;
  try {
    // Send exactly what the UI shows right now (checkbox included).
    const text = draftRules.value;
    const enabled = draftRulesEnabled.value === true;
    const res = await invoke('adblock:rules:set', { text, enabled });
    rulesDirty.value = false;
    if (res?.state) applyState(res.state);
    notify(t('customRulesSaved'), 'success');
  } catch (err) {
    const code = err?.message || '';
    if (code === 'too-large') notify(t('rulesTooLarge'), 'error');
    else if (code === 'too-many-lines') notify(t('rulesTooManyLines'), 'error');
    else notify(code || 'adblock:rules:set failed', 'error');
  } finally {
    savingRules.value = false;
  }
}

async function clearTemporary() {
  try {
    applyState(await invoke('adblock:whitelist:clear-temp'));
  } catch (err) {
    notify(err?.message || 'adblock:whitelist:clear-temp failed', 'error');
  }
}

function onRefreshEvent() {
  void refresh();
}

async function pollState() {
  if (!isPanelVisible()) return;
  try {
    applyState(await invoke('adblock:state'));
  } catch {
    // panel may be detached; ignore
  }
}

function onVisibilityChange() {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') void pollState();
}

onMounted(async () => {
  await load();
  offChanged = onChanged((next) => applyState(next));
  window.addEventListener('mir-adblock:refresh', onRefreshEvent);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
  // Counters change without a push (hot path only bumps memory), so poll gently while visible.
  refreshTimer = setInterval(() => {
    void pollState();
  }, 5000);
});

onBeforeUnmount(() => {
  try {
    offChanged?.();
  } catch {
    // ignore
  }
  window.removeEventListener('mir-adblock:refresh', onRefreshEvent);
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
});
</script>
