/**
 * Filter-list catalog + validation for user-provided sources and custom rules.
 *
 * Two kinds of sources exist:
 *   - built-ins: the hardcoded `RULE_SOURCES` catalog below (toggled through `config.sources`)
 *   - custom: user-added URLs stored in `config.customSources` (each entry carries its own
 *     `enabled` flag). Their `id` is generated in the main process from the URL and only ever
 *     contains `[a-z0-9_-]` — the id doubles as the cache file name (`sources/<id>.txt`).
 *
 * `url` never leaves the main process for built-in sources (the panel only sees metadata +
 * fetch status); custom sources show their own URL back to the user who typed it.
 */

export const RULE_SOURCES = [
  {
    id: 'easylist',
    name: 'EasyList',
    desc: '通用广告过滤主列表（最广泛使用；实测网络规则约 5.9 万条）',
    url: 'https://easylist.to/easylist/easylist.txt',
    homepage: 'https://easylist.to/',
    defaultEnabled: true
  },
  {
    id: 'easyprivacy',
    name: 'EasyPrivacy',
    desc: '追踪、遥测与指纹脚本（实测网络规则约 5.7 万条）',
    url: 'https://easylist.to/easylist/easyprivacy.txt',
    homepage: 'https://easylist.to/',
    defaultEnabled: true
  },
  {
    id: 'peter-lowe',
    name: "Peter Lowe's Ad servers",
    desc: '精简的广告/追踪域名清单（实测网络规则约 3500 条）',
    url: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext',
    homepage: 'https://pgl.yoyo.org/adservers/',
    defaultEnabled: true
  },
  {
    id: 'easylist-china',
    name: 'EasyList China',
    desc: '中文站点广告与追踪补充规则（实测网络规则约 1.1 万条）',
    url: 'https://easylist-downloads.adblockplus.org/easylistchina.txt',
    homepage: 'https://easylist.to/',
    defaultEnabled: false
  },
  {
    id: 'ublock-filters',
    name: 'uBlock Origin filters',
    desc: 'uBO 通用过滤器：主体是元素隐藏规则，本插件可用网络规则约 1700 条（含较多扩展语法）',
    url: 'https://ublockorigin.github.io/uAssets/filters/filters.txt',
    homepage: 'https://github.com/uBlockOrigin/uAssets',
    defaultEnabled: false
  },
  {
    id: 'ublock-privacy',
    name: 'uBlock Origin privacy',
    desc: 'uBO 隐私过滤器：主体是元素隐藏规则，网络规则约 1200 条',
    url: 'https://ublockorigin.github.io/uAssets/filters/privacy.txt',
    homepage: 'https://github.com/uBlockOrigin/uAssets',
    defaultEnabled: false
  },
  {
    id: 'ublock-badware',
    name: 'uBlock Origin badware',
    desc: 'uBO 恶意 / 欺诈域名列表：网络规则为主，实测约 4500 条，可用性高',
    url: 'https://ublockorigin.github.io/uAssets/filters/badware.txt',
    homepage: 'https://github.com/uBlockOrigin/uAssets',
    defaultEnabled: false
  },
  {
    id: 'adguard-chinese',
    name: 'AdGuard Chinese (uBO)',
    desc: 'AdGuard 中文过滤（uBO 兼容版）：实测网络规则约 1.2 万条，其余多为元素隐藏',
    url: 'https://filters.adtidy.org/extension/ublock/filters/224.txt',
    homepage: 'https://github.com/AdguardTeam/FiltersRegistry',
    defaultEnabled: false
  },
  {
    id: 'adguard-base',
    name: 'AdGuard Base (uBO)',
    desc: 'AdGuard 基础过滤（uBO 兼容版）：网络规则约 8.5 万条，体积约 6.8 MB，编译约 0.3–0.6 s、内存约 +100 MB',
    url: 'https://filters.adtidy.org/extension/ublock/filters/2.txt',
    homepage: 'https://github.com/AdguardTeam/FiltersRegistry',
    defaultEnabled: false
  }
];

export const RULE_SOURCE_IDS = RULE_SOURCES.map((s) => s.id);

export function getSource(id) {
  return RULE_SOURCES.find((s) => s.id === id) || null;
}

/** Metadata-only view of a built-in source (never exposes the raw URL to the renderer). */
export function describeSource(source) {
  return {
    id: source.id,
    name: source.name,
    desc: source.desc,
    homepage: source.homepage
  };
}

export function defaultSourceState() {
  const state = {};
  for (const source of RULE_SOURCES) state[source.id] = source.defaultEnabled === true;
  return state;
}

/**
 * Normalise the built-in source toggles. Only catalog ids survive: anything else (including
 * custom source ids — those carry their own `enabled` inside `config.customSources`) is dropped.
 */
export function normalizeSourceState(raw) {
  const defaults = defaultSourceState();
  if (!raw || typeof raw !== 'object') return defaults;
  const out = {};
  for (const id of RULE_SOURCE_IDS) {
    out[id] = typeof raw[id] === 'boolean' ? raw[id] : defaults[id];
  }
  return out;
}

// ---------------------------------------------------------------- custom source limits

export const MAX_CUSTOM_SOURCES = 20;
export const MAX_SOURCE_URL_LENGTH = 2048;
export const MAX_CUSTOM_SOURCE_NAME_LENGTH = 80;
export const MAX_CUSTOM_RULES_BYTES = 512 * 1024;
export const MAX_CUSTOM_RULES_LINES = 10000;

/** Custom source ids double as file names (`sources/<id>.txt`) — keep the charset strict. */
export const CUSTOM_SOURCE_ID_RE = /^c_[a-z0-9_-]{1,32}$/;

export function isSafeSourceId(id) {
  return typeof id === 'string' && CUSTOM_SOURCE_ID_RE.test(id);
}

// ---------------------------------------------------------------- URL validation

function stripBrackets(hostname) {
  return String(hostname ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '') // [::1] → ::1
    .replace(/\.+$/, ''); // FQDN trailing dot(s): "localhost." → "localhost"
}

/**
 * True for loopback / private / link-local / CGNAT targets and bare intranet names, so a
 * user-supplied list URL can never point the main process at the local machine or LAN.
 *
 * Trailing dots are stripped first, because `localhost.` / `foo.local.` / `intranet.` are
 * valid FQDNs that resolve to exactly the same (private) targets.
 */
export function isPrivateHostname(rawHost) {
  const host = stripBrackets(rawHost);
  if (!host) return true;
  if (host.startsWith('.') || host.includes('..')) return true; // empty labels: ".foo" / "foo..bar"
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  // Any IPv6 literal is rejected outright (loopback / ULA / link-local, and no public list
  // needs one); this also avoids partial IPv6 parsing.
  if (host.includes(':')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((o) => !Number.isFinite(o) || o > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (!host.includes('.')) return true; // single-label intranet host
  return false;
}

/**
 * Validate a user-supplied filter-list URL.
 * Only public http(s) URLs without credentials are accepted.
 * @returns {{ ok: true, url: string } | { ok: false, error: 'invalid-url' }}
 */
export function validateSourceUrl(raw) {
  const fail = { ok: false, error: 'invalid-url' };
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.length > MAX_SOURCE_URL_LENGTH) return fail;
  if (/\s/.test(text)) return fail;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return fail;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fail;
  if (!parsed.hostname) return fail;
  if (parsed.username || parsed.password) return fail; // never persist credentials
  if (isPrivateHostname(parsed.hostname)) return fail;
  // Normalise a public FQDN trailing dot ("example.com." → "example.com") so dedupe and the
  // cached id stay stable; private / single-label hosts were already rejected above.
  const host = stripBrackets(parsed.hostname);
  if (host !== parsed.hostname) {
    try {
      parsed.hostname = host;
    } catch {
      return fail;
    }
  }
  return { ok: true, url: parsed.toString() };
}

// ---------------------------------------------------------------- custom source helpers

/** FNV-1a (32-bit) → base36, 7 chars. Stable for the same URL across runs/platforms. */
export function hashSourceUrl(url) {
  let hash = 0x811c9dc5;
  const text = String(url ?? '');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, '0').slice(0, 8);
}

/** Generated id for a custom source: `c_<hash>` (charset `[a-z0-9_-]`). */
export function customSourceIdFor(url) {
  return `c_${hashSourceUrl(url)}`;
}

export function uniqueCustomSourceId(url, usedIds = new Set()) {
  const base = customSourceIdFor(url);
  if (!usedIds.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}_${n}`;
    if (!usedIds.has(candidate)) return candidate;
  }
  return `${base}_${Date.now().toString(36)}`;
}

export function customSourceNameFor(url) {
  try {
    return new URL(url).hostname.slice(0, MAX_CUSTOM_SOURCE_NAME_LENGTH);
  } catch {
    return String(url ?? '').slice(0, MAX_CUSTOM_SOURCE_NAME_LENGTH);
  }
}

export function normalizeSourceName(name, url) {
  const text = typeof name === 'string' ? name.trim() : '';
  if (text) return text.slice(0, MAX_CUSTOM_SOURCE_NAME_LENGTH);
  return customSourceNameFor(url);
}

/** Normalise `config.customSources`: validate URL, dedupe, repair ids, cap the count. */
export function normalizeCustomSources(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seenUrls = new Set();
  const seenIds = new Set();
  for (const item of list) {
    if (out.length >= MAX_CUSTOM_SOURCES) break;
    const row = item && typeof item === 'object' ? item : {};
    const check = validateSourceUrl(row.url);
    if (!check.ok) continue;
    const url = check.url;
    if (seenUrls.has(url)) continue;
    let id = isSafeSourceId(row.id) ? row.id : customSourceIdFor(url);
    if (seenIds.has(id)) id = uniqueCustomSourceId(url, seenIds);
    seenUrls.add(url);
    seenIds.add(id);
    out.push({
      id,
      name: normalizeSourceName(row.name, url),
      url,
      enabled: row.enabled !== false
    });
  }
  return out;
}

// ---------------------------------------------------------------- custom rules text

function byteLength(text) {
  const value = String(text ?? '');
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length;
  return value.length;
}

function truncateToBytes(text, maxBytes) {
  if (byteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (byteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/** Truncating normalisation used when loading `config.customRules` from the store. */
export function normalizeCustomRulesText(raw) {
  let text = normalizeNewlines(raw);
  if (!text) return '';
  const lines = text.split('\n');
  if (lines.length > MAX_CUSTOM_RULES_LINES) {
    text = lines.slice(0, MAX_CUSTOM_RULES_LINES).join('\n');
  }
  return truncateToBytes(text, MAX_CUSTOM_RULES_BYTES);
}

/**
 * Strict validation for user input: rejects instead of truncating so the panel can tell the
 * user their rules were not saved.
 * @returns {{ ok: true, text: string } | { ok: false, error: 'too-large' | 'too-many-lines' }}
 */
export function validateCustomRulesText(raw) {
  const text = normalizeNewlines(raw);
  if (byteLength(text) > MAX_CUSTOM_RULES_BYTES) return { ok: false, error: 'too-large' };
  if (text.split('\n').length > MAX_CUSTOM_RULES_LINES) return { ok: false, error: 'too-many-lines' };
  return { ok: true, text };
}

// ---------------------------------------------------------------- merged view

/**
 * Built-in catalog ∪ user custom sources, each with a resolved `enabled` flag.
 * Built-in toggles live in `config.sources`; custom entries carry their own flag.
 */
export function allSources(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const builtin = RULE_SOURCES.map((source) => {
    const toggle = cfg.sources && typeof cfg.sources === 'object' ? cfg.sources[source.id] : undefined;
    return {
      id: source.id,
      name: source.name,
      desc: source.desc,
      url: source.url,
      homepage: source.homepage,
      custom: false,
      enabled: typeof toggle === 'boolean' ? toggle : source.defaultEnabled === true
    };
  });
  const custom = (Array.isArray(cfg.customSources) ? cfg.customSources : []).map((source) => ({
    id: source.id,
    name: source.name,
    desc: '',
    url: source.url,
    homepage: '',
    custom: true,
    enabled: source.enabled !== false
  }));
  return [...builtin, ...custom];
}
