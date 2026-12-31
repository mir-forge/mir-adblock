/**
 * User-facing plugin state: on/off switch, per-site whitelist, block counters, and the
 * per-source enabled flags. Backed by MIR's plugin `ctx.store` (namespaced key/value),
 * so it survives restarts and is never written to a file the user has to manage.
 *
 * The store is deliberately synchronous: `handleRequest()` runs inside the request
 * filter hook and must answer synchronously, so the hot path only touches an in-memory
 * snapshot (`this.config`) and a counter — disk writes are debounced via `flushStats()`.
 */

import {
  MAX_CUSTOM_SOURCES,
  RULE_SOURCE_IDS,
  normalizeCustomRulesText,
  normalizeCustomSources,
  normalizeSourceName,
  normalizeSourceState,
  uniqueCustomSourceId,
  validateCustomRulesText,
  validateSourceUrl
} from './rules.js';

export const STORE_KEYS = {
  config: 'config',
  stats: 'stats'
};

export const DEFAULT_CONFIG = {
  enabled: true,
  sources: null, // filled by normalizeSourceState()
  customSources: [], // [{ id, name, url, enabled }] — user-added filter-list URLs
  customRulesEnabled: false,
  customRules: '', // raw ABP filter lines typed by the user
  whitelist: [], // permanent hostnames
  sessionWhitelist: [] // temporary hostnames, cleared on activation (i.e. on MIR restart)
};

export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Normalize arbitrary user input ("https://Example.com:8080/ad", "example.com", "*.x.com")
 * to a bare lowercase hostname. Returns '' when nothing usable is left.
 */
export function normalizeHost(input) {
  let raw = String(input ?? '').trim().toLowerCase();
  if (!raw) return '';
  raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // scheme
  raw = raw.replace(/^[^@]*@/, ''); // userinfo
  raw = raw.split(/[/?#]/)[0]; // path / query / fragment
  raw = raw.replace(/^\*\./, ''); // *.example.com
  raw = raw.replace(/^\.+/, '');
  raw = raw.split(':')[0]; // port
  if (!raw || /\s/.test(raw)) return '';
  // Hostname sanity: labels of [a-z0-9-], at least one dot OR 'localhost'.
  if (raw === 'localhost') return raw;
  if (!/^[a-z0-9.-]+$/.test(raw)) return '';
  if (!raw.includes('.')) return '';
  if (raw.startsWith('.') || raw.endsWith('.') || raw.includes('..')) return '';
  return raw;
}

/** `entry` matches `host` when equal or when `host` is a subdomain of `entry`. */
export function hostMatches(host, entry) {
  if (!host || !entry) return false;
  return host === entry || host.endsWith(`.${entry}`);
}

export function isWhitelisted(host, config) {
  const h = normalizeHost(host);
  if (!h || !config) return false;
  const all = [...(config.whitelist || []), ...(config.sessionWhitelist || [])];
  return all.some((entry) => hostMatches(h, entry));
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const dedupe = (list) => {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const host = normalizeHost(item);
      if (host && !out.includes(host)) out.push(host);
    }
    return out;
  };
  return {
    enabled: src.enabled !== false,
    // Only catalog ids survive here; custom source toggles live inside `customSources`.
    sources: normalizeSourceState(src.sources),
    // Explicitly re-validated on every saveConfig() — `saveConfig` goes through this function,
    // so a field missing here would be wiped by the next whitelist / toggle write.
    customSources: normalizeCustomSources(src.customSources),
    customRulesEnabled: src.customRulesEnabled === true,
    customRules: normalizeCustomRulesText(src.customRules),
    whitelist: dedupe(src.whitelist),
    sessionWhitelist: dedupe(src.sessionWhitelist)
  };
}

export function normalizeStats(raw, now = Date.now()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const today = dayKey(now);
  const storedDay = typeof src.day === 'string' ? src.day : today;
  const total = Number.isFinite(Number(src.total)) ? Math.max(0, Math.trunc(Number(src.total))) : 0;
  const todayCount = storedDay === today && Number.isFinite(Number(src.today)) ? Math.max(0, Math.trunc(Number(src.today))) : 0;
  return { day: today, today: todayCount, total };
}

export class AdblockStore {
  /**
   * @param {{ kv: { get: (key: string) => unknown, set: (key: string, value: unknown) => void }, now?: () => number }} options
   */
  constructor({ kv, now } = {}) {
    if (!kv || typeof kv.get !== 'function' || typeof kv.set !== 'function') {
      throw new Error('AdblockStore requires a kv adapter with get/set');
    }
    this.kv = kv;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.config = normalizeConfig(null);
    this.stats = normalizeStats(null, this.now());
    this.statsDirty = false;
    this.blockedSinceFlush = 0;
  }

  /** Load config + stats from the kv store; temporary whitelist entries are dropped. */
  load() {
    const rawConfig = this.kv.get(STORE_KEYS.config);
    const cfg = normalizeConfig(rawConfig);
    // "Temporary allow" is per-run: a session whitelist never survives a restart.
    if (cfg.sessionWhitelist.length) {
      cfg.sessionWhitelist = [];
      this.kv.set(STORE_KEYS.config, cfg);
    }
    this.config = cfg;
    this.stats = normalizeStats(this.kv.get(STORE_KEYS.stats), this.now());
    this.statsDirty = false;
    this.blockedSinceFlush = 0;
    return this.config;
  }

  getConfig() {
    return this.config;
  }

  saveConfig(patch = {}) {
    this.config = normalizeConfig({ ...this.config, ...patch });
    this.kv.set(STORE_KEYS.config, this.config);
    return this.config;
  }

  setEnabled(enabled) {
    return this.saveConfig({ enabled: enabled !== false });
  }

  setSourceEnabled(id, enabled) {
    if (RULE_SOURCE_IDS.includes(id)) {
      const sources = { ...this.config.sources, [id]: enabled !== false };
      return this.saveConfig({ sources });
    }
    const customSources = this.config.customSources || [];
    if (!customSources.some((source) => source.id === id)) throw new Error('unknown-source');
    return this.saveConfig({
      customSources: customSources.map((source) =>
        source.id === id ? { ...source, enabled: enabled !== false } : source
      )
    });
  }

  // ------------------------------------------------------------------ custom sources

  /**
   * Add a user-supplied filter-list URL. The id is generated here (never taken from the
   * caller) so it is always safe to use as `sources/<id>.txt`.
   * @returns {{ source: { id: string, name: string, url: string, enabled: boolean }, added: true }}
   */
  addCustomSource(input = {}) {
    const check = validateSourceUrl(input?.url);
    if (!check.ok) throw new Error('invalid-url');
    const url = check.url;
    const customSources = this.config.customSources || [];
    if (customSources.some((source) => source.url === url)) throw new Error('duplicate-url');
    if (customSources.length >= MAX_CUSTOM_SOURCES) throw new Error('too-many-sources');
    const id = uniqueCustomSourceId(url, new Set(customSources.map((source) => source.id)));
    const source = { id, name: normalizeSourceName(input?.name, url), url, enabled: true };
    this.saveConfig({ customSources: [...customSources, source] });
    return { source, added: true };
  }

  removeCustomSource(id) {
    const customSources = this.config.customSources || [];
    const next = customSources.filter((source) => source.id !== id);
    if (next.length === customSources.length) return { id, removed: false };
    this.saveConfig({ customSources: next });
    return { id, removed: true };
  }

  // ------------------------------------------------------------------ custom rules

  /** Save the user's own filter lines. Rejects oversized input instead of truncating. */
  setCustomRules({ text, enabled } = {}) {
    const check = validateCustomRulesText(text);
    if (!check.ok) throw new Error(check.error);
    const nextEnabled = typeof enabled === 'boolean' ? enabled : this.config.customRulesEnabled === true;
    this.saveConfig({ customRules: check.text, customRulesEnabled: nextEnabled });
    return { text: this.config.customRules, enabled: this.config.customRulesEnabled };
  }

  /** @returns {{ host: string, added: boolean, temporary: boolean }} */
  addWhitelist(input, { temporary = false } = {}) {
    const host = normalizeHost(input);
    if (!host) throw new Error('invalid-host');
    const key = temporary ? 'sessionWhitelist' : 'whitelist';
    const list = this.config[key] || [];
    if (list.includes(host)) return { host, added: false, temporary };
    // An entry promoted from temporary to permanent replaces the temporary one.
    const patch = { [key]: [...list, host] };
    if (!temporary && (this.config.sessionWhitelist || []).includes(host)) {
      patch.sessionWhitelist = this.config.sessionWhitelist.filter((h) => h !== host);
    }
    this.saveConfig(patch);
    return { host, added: true, temporary };
  }

  removeWhitelist(input) {
    const host = normalizeHost(input);
    if (!host) return { host: '', removed: false };
    const whitelist = (this.config.whitelist || []).filter((h) => h !== host);
    const sessionWhitelist = (this.config.sessionWhitelist || []).filter((h) => h !== host);
    const removed = whitelist.length !== (this.config.whitelist || []).length || sessionWhitelist.length !== (this.config.sessionWhitelist || []).length;
    if (removed) this.saveConfig({ whitelist, sessionWhitelist });
    return { host, removed };
  }

  clearSessionWhitelist() {
    if (!(this.config.sessionWhitelist || []).length) return this.config;
    return this.saveConfig({ sessionWhitelist: [] });
  }

  /** Whitelist as a flat list for the UI: permanent entries first. */
  listWhitelist() {
    const permanent = (this.config.whitelist || []).map((host) => ({ host, temporary: false }));
    const temporary = (this.config.sessionWhitelist || []).map((host) => ({ host, temporary: true }));
    return [...permanent, ...temporary];
  }

  getStats() {
    const today = dayKey(this.now());
    if (this.stats.day !== today) {
      this.stats = { day: today, today: 0, total: this.stats.total };
      this.statsDirty = true;
    }
    return { ...this.stats };
  }

  /** Hot path: bump the counters in memory only; `flushStats()` persists them. */
  bumpBlocked(count = 1) {
    const today = dayKey(this.now());
    if (this.stats.day !== today) this.stats = { day: today, today: 0, total: this.stats.total };
    this.stats.today += count;
    this.stats.total += count;
    this.blockedSinceFlush += count;
    this.statsDirty = true;
    return this.stats;
  }

  /** Persist counters if anything changed. Safe to call often. */
  flushStats() {
    if (!this.statsDirty) return false;
    this.statsDirty = false;
    this.blockedSinceFlush = 0;
    this.kv.set(STORE_KEYS.stats, { ...this.stats });
    return true;
  }

  resetStats() {
    this.stats = { day: dayKey(this.now()), today: 0, total: 0 };
    this.statsDirty = true;
    this.flushStats();
    return { ...this.stats };
  }
}
