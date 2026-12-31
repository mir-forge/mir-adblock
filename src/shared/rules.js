/**
 * Filter-list catalog. Each source is a plain-text Adblock Plus filter list.
 *
 * Only `id` / `name` / `desc` / `url` / `defaultEnabled` are user-visible. The `url`
 * never leaves the main process (the panel only sees the metadata + fetch status).
 */

export const RULE_SOURCES = [
  {
    id: 'easylist',
    name: 'EasyList',
    desc: '通用广告过滤主列表（最广泛使用）',
    url: 'https://easylist.to/easylist/easylist.txt',
    homepage: 'https://easylist.to/',
    defaultEnabled: true
  },
  {
    id: 'easyprivacy',
    name: 'EasyPrivacy',
    desc: '追踪、遥测与指纹脚本',
    url: 'https://easylist.to/easylist/easyprivacy.txt',
    homepage: 'https://easylist.to/',
    defaultEnabled: true
  },
  {
    id: 'peter-lowe',
    name: "Peter Lowe's Ad servers",
    desc: '精简的广告/追踪域名清单',
    url: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext',
    homepage: 'https://pgl.yoyo.org/adservers/',
    defaultEnabled: true
  },
  {
    id: 'easylist-china',
    name: 'EasyList China',
    desc: '中文站点广告与追踪补充规则',
    url: 'https://easylist-downloads.adblockplus.org/easylistchina.txt',
    homepage: 'https://easylist.to/',
    defaultEnabled: false
  },
  {
    id: 'ublock-filters',
    name: 'uBlock Origin filters',
    desc: 'uBO 通用过滤器（含较多扩展语法）',
    url: 'https://ublockorigin.github.io/uAssets/filters/filters.txt',
    homepage: 'https://github.com/uBlockOrigin/uAssets',
    defaultEnabled: false
  },
  {
    id: 'ublock-privacy',
    name: 'uBlock Origin privacy',
    desc: 'uBO 隐私过滤器（追踪与指纹）',
    url: 'https://ublockorigin.github.io/uAssets/filters/privacy.txt',
    homepage: 'https://github.com/uBlockOrigin/uAssets',
    defaultEnabled: false
  }
];

export const RULE_SOURCE_IDS = RULE_SOURCES.map((s) => s.id);

export function getSource(id) {
  return RULE_SOURCES.find((s) => s.id === id) || null;
}

/** Metadata-only view of a source (never exposes the raw URL to the renderer). */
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

export function normalizeSourceState(raw) {
  const defaults = defaultSourceState();
  if (!raw || typeof raw !== 'object') return defaults;
  const out = {};
  for (const id of RULE_SOURCE_IDS) {
    out[id] = typeof raw[id] === 'boolean' ? raw[id] : defaults[id];
  }
  return out;
}
