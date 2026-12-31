/**
 * AdblockController: owns the FiltersEngine lifecycle (download → compile → cache →
 * match) and the synchronous request handler registered with MIR's browser hook.
 *
 * No Electron imports: `fetchImpl`, `logger`, `now` and the data dir are injected, so the
 * whole controller can be unit-tested with a fake fetch.
 */

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  buildEngine,
  countRules,
  deserializeEngine,
  hostOf,
  matchRequest,
  pageUrlOf,
  serializeEngine
} from '../shared/engine.js';
import { BUILTIN_RULES, BUILTIN_SNAPSHOT_VERSION } from '../shared/builtin-rules.js';
import { RULE_SOURCES, getSource } from '../shared/rules.js';
import { isWhitelisted } from '../shared/store.js';

export const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 45 * 1000;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

/** Unique temp-file name so concurrent writers never clobber each other's `.tmp`. */
function tmpPathFor(target) {
  return `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

/**
 * Read a response body as UTF-8 text while enforcing a byte budget.
 *
 * 1) `Content-Length` is checked *before* reading anything (declared size over budget →
 *    caller aborts immediately, no body downloaded).
 * 2) When the response is streamed (`res.body.getReader()`), the running byte count is
 *    checked on every chunk and the stream is cancelled as soon as it crosses the limit
 *    — so a missing / lying `Content-Length` can't make us buffer an unbounded body.
 */
async function readTextWithLimit(res, limit, onOverLimit) {
  const declared = Number(res?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try {
      onOverLimit?.();
    } catch {
      // ignore
    }
    throw new Error('response too large');
  }

  const body = res?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let total = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total > limit) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          try {
            onOverLimit?.();
          } catch {
            // ignore
          }
          throw new Error('response too large');
        }
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > limit) {
    try {
      onOverLimit?.();
    } catch {
      // ignore
    }
    throw new Error('response too large');
  }
  return text;
}

const ENGINE_FILE = 'engine.bin';
const META_FILE = 'engine-meta.json';
const SOURCES_DIR = 'sources';

const EMPTY_META = {
  version: 1,
  builtin: true,
  builtinVersion: BUILTIN_SNAPSHOT_VERSION,
  ruleCount: { total: 0, networkFilters: 0, cosmeticFilters: 0 },
  updatedAt: null,
  lastAttemptAt: null,
  lastError: null,
  sources: {}
};

function sanitizeMeta(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sources = {};
  const rawSources = src.sources && typeof src.sources === 'object' ? src.sources : {};
  for (const id of Object.keys(rawSources)) {
    const row = rawSources[id] && typeof rawSources[id] === 'object' ? rawSources[id] : {};
    sources[id] = {
      etag: typeof row.etag === 'string' ? row.etag : null,
      lastModified: typeof row.lastModified === 'string' ? row.lastModified : null,
      fetchedAt: Number.isFinite(Number(row.fetchedAt)) ? Number(row.fetchedAt) : null,
      bytes: Number.isFinite(Number(row.bytes)) ? Number(row.bytes) : 0,
      error: typeof row.error === 'string' ? row.error : null
    };
  }
  return {
    version: 1,
    builtin: src.builtin !== false,
    builtinVersion: BUILTIN_SNAPSHOT_VERSION,
    ruleCount: {
      total: Number(src?.ruleCount?.total) || 0,
      networkFilters: Number(src?.ruleCount?.networkFilters) || 0,
      cosmeticFilters: Number(src?.ruleCount?.cosmeticFilters) || 0
    },
    updatedAt: Number.isFinite(Number(src.updatedAt)) ? Number(src.updatedAt) : null,
    lastAttemptAt: Number.isFinite(Number(src.lastAttemptAt)) ? Number(src.lastAttemptAt) : null,
    lastError: typeof src.lastError === 'string' ? src.lastError : null,
    sources
  };
}

export class AdblockController {
  /**
   * @param {{
   *   store: import('../shared/store.js').AdblockStore,
   *   dataDir: string,
   *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
   *   logger?: { info?: Function, warn?: Function, error?: Function },
   *   now?: () => number
   * }} options
   */
  constructor({ store, dataDir, fetchImpl, logger, now } = {}) {
    this.store = store;
    this.dataDir = dataDir;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
    this.logger = logger || console;
    this.now = typeof now === 'function' ? now : () => Date.now();

    this.engine = null;
    this.meta = { ...EMPTY_META, sources: {} };
    this.supported = false;
    this.refreshing = null;
    /** Serialises every write path (refresh / source toggle) so no two rebuilds race. */
    this.queue = Promise.resolve();
    this.lastError = null;
    this.disposed = false;
  }

  /**
   * Run `fn` exclusively: every engine rebuild (scheduled refresh, manual refresh, source
   * toggle) goes through this queue, so `engine.bin` / `engine-meta.json` are never written
   * concurrently and an in-flight rebuild is always finished before the next one starts.
   */
  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  setSupported(supported) {
    this.supported = Boolean(supported);
  }

  // ------------------------------------------------------------------ paths

  get enginePath() {
    return join(this.dataDir, ENGINE_FILE);
  }

  get metaPath() {
    return join(this.dataDir, META_FILE);
  }

  sourcePath(id) {
    return join(this.dataDir, SOURCES_DIR, `${id}.txt`);
  }

  async ensureDirs() {
    await fsp.mkdir(join(this.dataDir, SOURCES_DIR), { recursive: true });
  }

  // ------------------------------------------------------------------ cache

  async readMeta() {
    try {
      const raw = await fsp.readFile(this.metaPath, 'utf8');
      return sanitizeMeta(JSON.parse(raw));
    } catch {
      return sanitizeMeta(null);
    }
  }

  async writeMeta(meta) {
    await this.ensureDirs();
    const tmp = tmpPathFor(this.metaPath);
    await fsp.writeFile(tmp, JSON.stringify(meta, null, 2), 'utf8');
    await fsp.rename(tmp, this.metaPath);
  }

  async readSourceText(id) {
    try {
      return await fsp.readFile(this.sourcePath(id), 'utf8');
    } catch {
      return null;
    }
  }

  async writeSourceText(id, text) {
    await this.ensureDirs();
    const target = this.sourcePath(id);
    const tmp = tmpPathFor(target);
    await fsp.writeFile(tmp, text, 'utf8');
    await fsp.rename(tmp, target);
  }

  // ------------------------------------------------------------------ engine lifecycle

  /** Build the bootstrap engine from the bundled snapshot (no network needed). */
  buildBuiltinEngine() {
    const engine = buildEngine(BUILTIN_RULES);
    const ruleCount = countRules(engine);
    this.engine = engine;
    this.meta = {
      ...this.meta,
      builtin: true,
      builtinVersion: BUILTIN_SNAPSHOT_VERSION,
      ruleCount
    };
    return engine;
  }

  /** Combine the cached text of every enabled source that we actually have on disk. */
  async combinedFiltersText() {
    const config = this.store.getConfig();
    const parts = [];
    for (const source of RULE_SOURCES) {
      if (!config.sources?.[source.id]) continue;
      const text = await this.readSourceText(source.id);
      if (text && text.trim()) parts.push(text);
    }
    return parts.join('\n');
  }

  /** Compile an engine from whatever we have on disk; persist it when it came from lists. */
  async rebuildFromCache({ persist = true } = {}) {
    const text = await this.combinedFiltersText();
    if (!text.trim()) {
      this.buildBuiltinEngine();
      this.logger?.info?.('[mir-adblock] no cached filter lists yet — using bundled snapshot');
      return { builtin: true, ruleCount: this.meta.ruleCount };
    }
    const engine = buildEngine(text);
    const ruleCount = countRules(engine);
    this.engine = engine;
    this.meta = {
      ...this.meta,
      builtin: false,
      ruleCount,
      updatedAt: this.now(),
      lastError: null
    };
    if (persist) {
      await this.persistEngine(engine);
    }
    return { builtin: false, ruleCount };
  }

  async persistEngine(engine) {
    await this.ensureDirs();
    try {
      const serialized = serializeEngine(engine);
      const tmp = tmpPathFor(this.enginePath);
      await fsp.writeFile(tmp, Buffer.from(serialized));
      await fsp.rename(tmp, this.enginePath);
      await this.writeMeta(this.meta);
    } catch (err) {
      this.logger?.warn?.(`[mir-adblock] failed to persist engine cache: ${err?.message || err}`);
    }
  }

  /**
   * Load the cached engine if present, otherwise compile the bundled snapshot.
   * Never throws: a corrupt cache simply falls back to the builtin rules.
   */
  async init() {
    await this.ensureDirs();
    this.meta = await this.readMeta();
    let loaded = false;
    if (this.meta.builtin === false) {
      try {
        const bytes = await fsp.readFile(this.enginePath);
        if (bytes.length > 0) {
          const engine = deserializeEngine(new Uint8Array(bytes));
          this.engine = engine;
          this.meta.ruleCount = countRules(engine);
          loaded = true;
          this.logger?.info?.(
            `[mir-adblock] engine restored from cache (${this.meta.ruleCount.total} filters)`
          );
        }
      } catch (err) {
        this.logger?.warn?.(
          `[mir-adblock] engine cache unusable (${err?.message || err}) — falling back to snapshot`
        );
      }
    }
    if (!loaded) {
      this.buildBuiltinEngine();
      this.meta.updatedAt = null;
    }
    return this.getStatus();
  }

  // ------------------------------------------------------------------ fetching

  /** Single source fetch with conditional headers. Returns { changed, text?, error? }. */
  async fetchSource(source, { force = false } = {}) {
    if (!this.fetchImpl) return { changed: false, error: 'no-fetch' };
    const prev = this.meta.sources?.[source.id] || {};
    const cached = await this.readSourceText(source.id);
    const headers = {
      Accept: 'text/plain, text/*, */*;q=0.8',
      'Cache-Control': 'no-cache'
    };
    if (!force && cached != null) {
      if (prev.etag) headers['If-None-Match'] = prev.etag;
      if (prev.lastModified) headers['If-Modified-Since'] = prev.lastModified;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
    try {
      const res = await this.fetchImpl(source.url, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: controller?.signal
      });
      const status = Number(res?.status) || 0;
      if (status === 304 && cached != null) {
        this.meta.sources[source.id] = {
          ...prev,
          fetchedAt: this.now(),
          bytes: cached.length,
          error: null
        };
        return { changed: false, text: cached };
      }
      if (status < 200 || status >= 300) {
        return { changed: false, text: cached ?? null, error: `HTTP ${status || 'error'}` };
      }
      // Byte budget is enforced while reading: Content-Length first (abort without
      // downloading), then the streaming byte count (cancel the stream on overrun).
      const text = await readTextWithLimit(res, MAX_SOURCE_BYTES, () => {
        try {
          controller?.abort();
        } catch {
          // ignore
        }
      });
      if (!text || !text.trim()) {
        return { changed: false, text: cached ?? null, error: 'empty response' };
      }
      const changed = cached == null || cached !== text;
      if (changed) await this.writeSourceText(source.id, text);
      const headerGet = (name) => {
        try {
          return res.headers?.get?.(name) ?? null;
        } catch {
          return null;
        }
      };
      this.meta.sources[source.id] = {
        etag: headerGet('etag'),
        lastModified: headerGet('last-modified'),
        fetchedAt: this.now(),
        bytes: text.length,
        error: null
      };
      return { changed, text };
    } catch (err) {
      const message = err?.name === 'AbortError' ? 'timeout' : err?.message || String(err);
      return { changed: false, text: cached ?? null, error: message };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Refresh every enabled source (conditional requests unless `force`), then recompile.
   * Concurrent calls share the same in-flight promise; the actual work runs inside the
   * exclusive queue so it can never overlap with a source toggle's rebuild.
   */
  async refresh({ force = false } = {}) {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.enqueue(() => this._refresh({ force })).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async _refresh({ force }) {
    if (this.disposed) return { updated: false, reason: 'disposed' };
    const startedAt = this.now();
    this.meta.lastAttemptAt = startedAt;
    const config = this.store.getConfig();
    const enabled = RULE_SOURCES.filter((s) => config.sources?.[s.id]);
    if (!enabled.length) {
      this.meta.lastError = 'no-source-enabled';
      await this.writeMeta(this.meta).catch(() => {});
      return { updated: false, reason: 'no-source-enabled', sources: [] };
    }

    const results = [];
    let anyChanged = false;
    let anyOk = false;
    for (const source of enabled) {
      if (this.disposed) break;
      const result = await this.fetchSource(source, { force });
      const row = this.meta.sources[source.id] || {};
      if (result.error) {
        row.error = result.error;
        this.meta.sources[source.id] = row;
      } else {
        anyOk = true;
        if (result.changed) anyChanged = true;
      }
      results.push({ id: source.id, changed: Boolean(result.changed), error: result.error || null });
    }

    const failures = results.filter((r) => r.error);
    this.meta.lastError = anyOk ? null : failures.map((r) => `${r.id}: ${r.error}`).join('; ') || null;

    // Recompile when any list changed, when we still run on the bundled snapshot, or
    // when the user asked for a forced refresh and something succeeded.
    const shouldRebuild = anyChanged || this.meta.builtin || (force && anyOk);
    let rebuildError = null;
    let updated = false;
    if (shouldRebuild) {
      const wasBuiltin = Boolean(this.meta.builtin);
      try {
        const rebuildResult = await this.rebuildFromCache({ persist: true });
        const nowBuiltin = Boolean(rebuildResult?.builtin ?? this.meta.builtin);
        // "updated" means the engine now runs on freshly fetched / newly compiled full
        // lists: a failed fetch (still on the bundled snapshot) is not an update.
        updated = anyOk && !nowBuiltin && (anyChanged || wasBuiltin);
        this.meta.lastAttemptAt = startedAt;
        if (anyOk) this.meta.lastError = null;
        await this.writeMeta(this.meta).catch(() => {});
      } catch (err) {
        rebuildError = err?.message || String(err);
        this.meta.lastError = rebuildError;
        this.logger?.warn?.(`[mir-adblock] engine rebuild failed: ${rebuildError}`);
        await this.writeMeta(this.meta).catch(() => {});
      }
    } else {
      await this.writeMeta(this.meta).catch(() => {});
    }

    const summary = {
      updated: Boolean(updated && !rebuildError),
      builtin: this.meta.builtin,
      ruleCount: this.meta.ruleCount,
      sources: results,
      error: this.meta.lastError
    };
    this.logger?.info?.(
      `[mir-adblock] refresh done: updated=${summary.updated} builtin=${summary.builtin} filters=${summary.ruleCount?.total ?? 0}`
    );
    return summary;
  }

  /** Refresh only when the cache is older than `maxAgeMs` (or nothing was ever fetched). */
  async refreshIfStale(maxAgeMs = REFRESH_INTERVAL_MS) {
    if (this.meta.builtin) return this.refresh({ force: false });
    const last = Number(this.meta.updatedAt) || 0;
    if (this.now() - last < maxAgeMs) return { updated: false, reason: 'fresh' };
    return this.refresh({ force: false });
  }

  /** Toggle a source and recompile from cache (fetching if that source has no text yet). */
  async setSourceEnabled(id, enabled) {
    const source = getSource(id);
    if (!source) throw new Error(`unknown source: ${id}`);
    // Same exclusive queue as refresh(): toggling while a scheduled refresh is rebuilding
    // must wait for it instead of writing engine.bin / engine-meta.json concurrently.
    return this.enqueue(async () => {
      this.store.setSourceEnabled(id, enabled);
      if (enabled) {
        const cached = await this.readSourceText(id);
        if (cached == null) {
          const res = await this.fetchSource(source, { force: true });
          if (res.error) {
            this.meta.sources[id] = { ...(this.meta.sources[id] || {}), error: res.error };
          }
        }
      }
      await this.rebuildFromCache({ persist: true });
      await this.writeMeta(this.meta).catch(() => {});
      return this.getStatus();
    });
  }

  // ------------------------------------------------------------------ matching

  /**
   * Synchronous request-filter handler registered with MIR.
   * Returns `'block'` to cancel the request, `undefined` to let it through.
   */
  handleRequest(details) {
    if (!this.supported || !this.engine) return undefined;
    const config = this.store.getConfig();
    if (!config.enabled) return undefined;

    const url = typeof details?.url === 'string' ? details.url : '';
    if (!/^https?:\/\//i.test(url)) return undefined;

    const host = hostOf(url);
    if (!host) return undefined;
    const sourceHost = hostOf(pageUrlOf(details));

    if (isWhitelisted(host, config) || (sourceHost && isWhitelisted(sourceHost, config))) {
      return undefined;
    }

    const result = matchRequest(this.engine, details);
    if (!result.block) return undefined;

    this.store.bumpBlocked(1);
    return 'block';
  }

  // ------------------------------------------------------------------ status

  getStatus() {
    const config = this.store.getConfig();
    const sources = RULE_SOURCES.map((source) => {
      const row = this.meta.sources?.[source.id] || {};
      return {
        id: source.id,
        name: source.name,
        desc: source.desc,
        homepage: source.homepage,
        enabled: Boolean(config.sources?.[source.id]),
        fetchedAt: row.fetchedAt ?? null,
        bytes: row.bytes ?? 0,
        error: row.error ?? null
      };
    });
    return {
      supported: this.supported,
      enabled: config.enabled,
      stats: this.store.getStats(),
      whitelist: this.store.listWhitelist(),
      sources,
      engine: {
        ready: Boolean(this.engine),
        builtin: Boolean(this.meta.builtin),
        builtinVersion: this.meta.builtinVersion,
        ruleCount: this.meta.ruleCount || { total: 0, networkFilters: 0, cosmeticFilters: 0 },
        updatedAt: this.meta.updatedAt ?? null,
        lastAttemptAt: this.meta.lastAttemptAt ?? null,
        lastError: this.meta.lastError ?? null,
        refreshing: Boolean(this.refreshing)
      },
      dataDir: this.dataDir
    };
  }

  stop() {
    this.disposed = true;
  }
}
