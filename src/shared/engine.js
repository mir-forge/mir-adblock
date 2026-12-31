/**
 * Thin, Electron-free wrapper around @ghostery/adblocker's `FiltersEngine`.
 *
 * We intentionally use the core package (NOT `@ghostery/adblocker-electron`): the
 * Electron wrapper installs its own `session.webRequest.onBeforeRequest` listener and
 * would fight with MIR's browser session. Here the engine is a pure matcher — MIR owns
 * the request pipeline and calls our synchronous filter handler.
 */

import { FiltersEngine, Request } from '@ghostery/adblocker';

/**
 * Engine config: network filters only. Cosmetic filtering (element hiding / scriptlets)
 * needs DOM injection, which a request-level hook cannot do — disabling it cuts memory
 * and serialized size substantially.
 */
export const ENGINE_OPTIONS = Object.freeze({
  enableCompression: true,
  loadNetworkFilters: true,
  loadExceptionFilters: true,
  loadCosmeticFilters: false,
  loadGenericCosmeticsFilters: false,
  loadExtendedSelectors: false,
  loadCSPFilters: false,
  loadPreprocessors: false,
  enableHtmlFiltering: false,
  enableMutationObserver: false,
  enablePushInjectionsOnNavigationEvents: false,
  guessRequestTypeFromUrl: true,
  integrityCheck: true
});

/**
 * Parse a combined filter-list text into a fresh engine.
 * Throws if the input is unusable (caller falls back to the previous engine).
 */
export function buildEngine(filtersText) {
  const text = String(filtersText ?? '');
  if (!text.trim()) throw new Error('empty filters');
  return FiltersEngine.parse(text, ENGINE_OPTIONS);
}

export function serializeEngine(engine) {
  return engine.serialize();
}

export function deserializeEngine(bytes) {
  const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return FiltersEngine.deserialize(buffer);
}

/** Count of compiled network filters (cosmetic filters are disabled). */
export function countRules(engine) {
  try {
    const { networkFilters, cosmeticFilters } = engine.getFilters();
    return {
      networkFilters: networkFilters.length,
      cosmeticFilters: cosmeticFilters.length,
      total: networkFilters.length + cosmeticFilters.length
    };
  } catch {
    return { networkFilters: 0, cosmeticFilters: 0, total: 0 };
  }
}

/** Map Chromium/Electron resource types to the request types the engine understands. */
export function normalizeResourceType(raw) {
  const t = String(raw ?? '').toLowerCase();
  switch (t) {
    case 'main_frame':
    case 'mainframe':
      return 'main_frame';
    case 'sub_frame':
    case 'subframe':
      return 'sub_frame';
    case 'stylesheet':
    case 'style':
      return 'stylesheet';
    case 'script':
      return 'script';
    case 'image':
    case 'imageset':
      return 'image';
    case 'font':
      return 'font';
    case 'object':
    case 'object_subrequest':
      return 'object';
    case 'xmlhttprequest':
    case 'xhr':
    case 'fetch':
      return 'xmlhttprequest';
    case 'ping':
    case 'beacon':
      return 'ping';
    case 'media':
      return 'media';
    case 'websocket':
    case 'web_socket':
      return 'websocket';
    case 'csp_report':
    case 'cspreport':
      return 'csp_report';
    default:
      return 'other';
  }
}

/**
 * Page URL that initiated the request (used as the engine's `sourceUrl`, i.e. the
 * `$third-party` / `$domain=` context and the "allow this site" whitelist key).
 *
 * Order matters: MIR fills `frameUrl` with `details.referrer || details.frame?.url`,
 * which is the most reliable page URL; `sourceUrl` / `referrer` / `initiator` are kept
 * as fallbacks for other hook shapes / older MIR builds.
 */
export function pageUrlOf(details = {}) {
  const d = details && typeof details === 'object' ? details : {};
  for (const key of ['frameUrl', 'sourceUrl', 'referrer', 'initiator']) {
    const value = d[key];
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

/**
 * Synchronous match. `request` is whatever MIR's request-filter hook hands us:
 * we rely on `url`, and read the page URL via `pageUrlOf()` (frameUrl → sourceUrl →
 * referrer → initiator) plus the optional `resourceType`.
 *
 * @returns {{ block: boolean, filter: string | null, exception: string | null }}
 */
export function matchRequest(engine, details = {}) {
  const url = typeof details?.url === 'string' ? details.url : '';
  if (!engine || !url) return { block: false, filter: null, exception: null };

  const sourceUrl = pageUrlOf(details) || undefined;

  const type = normalizeResourceType(details.resourceType ?? details.type);
  const requestId = details.id != null ? String(details.id) : '0';
  const tabId = Number.isFinite(Number(details.webContentsId))
    ? Number(details.webContentsId)
    : Number.isFinite(Number(details.tabId))
      ? Number(details.tabId)
      : 0;

  let request;
  try {
    request = Request.fromRawDetails({ requestId, tabId, url, sourceUrl, type });
  } catch {
    return { block: false, filter: null, exception: null };
  }

  let response;
  try {
    response = engine.match(request);
  } catch {
    return { block: false, filter: null, exception: null };
  }

  const block = Boolean(response && response.match);
  let filter = null;
  let exception = null;
  if (block && response.filter && typeof response.filter.toString === 'function') {
    try {
      filter = response.filter.toString();
    } catch {
      filter = null;
    }
  }
  if (!block && response && response.exception && typeof response.exception.toString === 'function') {
    try {
      exception = response.exception.toString();
    } catch {
      exception = null;
    }
  }
  return { block, filter, exception };
}

/** Hostname of an http(s) URL, or '' — small helper that avoids a URL() throw on junk. */
export function hostOf(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}
