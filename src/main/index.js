/**
 * mir-adblock main-process plugin entry.
 *
 * Registers a synchronous request filter with MIR's browser session hook
 * (`ctx.browser.addRequestFilter`) that consults a @ghostery/adblocker `FiltersEngine`
 * and returns `'block'` for matched ad / tracker requests.
 *
 * Graceful degradation: on MIR builds that don't expose `ctx.browser.addRequestFilter`
 * the plugin still activates, the panel shows "需要 MIR ≥ 0.3.177" and nothing is hooked.
 *
 * Rule lists are fetched through the Electron session (`session.fromPartition('persist:browser')`
 * → `session.fetch`), never Node's global fetch: Node's fetch ignores HTTP_PROXY / the MIR
 * proxy setting, so downloads would fail behind a proxy while the session stack follows it.
 */

import { AdblockStore } from '../shared/store.js';
import { resolveAdblockDataDir } from '../shared/paths.js';
import { AdblockController, REFRESH_INTERVAL_MS } from './controller.js';

const STATS_FLUSH_MS = 15 * 1000;
const STARTUP_REFRESH_DELAY_MS = 6 * 1000;

let active = null;

function wrap(fn) {
  return async (...args) => {
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };
}

/** A fetch bound to MIR's browser session so it honors the app's proxy configuration. */
function createSessionFetch(ctx) {
  try {
    const electron = ctx.require('electron');
    const ses = electron?.session?.fromPartition?.('persist:browser', { cache: true });
    if (ses && typeof ses.fetch === 'function') {
      return (url, init) => ses.fetch(url, init);
    }
  } catch (err) {
    ctx.logger?.warn?.(`[mir-adblock] session fetch unavailable: ${err?.message || err}`);
  }
  if (typeof globalThis.fetch === 'function') {
    ctx.logger?.warn?.(
      '[mir-adblock] falling back to Node global fetch — NOT the session network stack, so a configured proxy may be bypassed'
    );
    return (url, init) => globalThis.fetch(url, init);
  }
  ctx.logger?.warn?.('[mir-adblock] no fetch implementation available — filter lists cannot be downloaded');
  return null;
}

function readProxySummary(ctx) {
  try {
    const cfg = ctx.browser?.getProxyConfig?.();
    if (!cfg || typeof cfg !== 'object') return null;
    return { mode: cfg.mode || 'system', enabled: cfg.mode === 'custom' || cfg.mode === 'system' };
  } catch {
    return null;
  }
}

function readHookStats(ctx) {
  try {
    const stats = ctx.browser?.getRequestFilterStats?.();
    if (!stats || typeof stats !== 'object') return null;
    const blocked = stats.blocked && typeof stats.blocked === 'object' ? stats.blocked : {};
    // MIR keys the per-filter counters by the manifest id (`mir-adblock`), not by the
    // filter's own id — prefer ctx.pluginId and fall back to the constant.
    const key = ctx.pluginId || 'mir-adblock';
    return {
      evaluated: Number(stats.evaluated) || 0,
      blockedByThisPlugin: Number(blocked[key]) || 0
    };
  } catch {
    return null;
  }
}

export async function activate(ctx) {
  const dataDir = resolveAdblockDataDir({
    env: process.env,
    userData: ctx?.paths?.userData || '',
    home: ctx?.paths?.home
  });

  const kv = {
    get: (key) => ctx.store.get(key),
    set: (key, value) => ctx.store.set(key, value)
  };
  const store = new AdblockStore({ kv });
  store.load();

  const fetchImpl = createSessionFetch(ctx);
  const controller = new AdblockController({ store, dataDir, fetchImpl, logger: ctx.logger });

  // ---- request filter hook (optional: only MIR >= 0.3.177 exposes it) -------------
  const browser = ctx.browser || {};
  const hookAvailable = typeof browser.addRequestFilter === 'function';
  let disposeFilter = null;
  let supported = hookAvailable;
  if (hookAvailable) {
    try {
      const dispose = browser.addRequestFilter({
        id: 'adblock',
        urls: ['*://*/*'],
        handler: (details) => controller.handleRequest(details)
      });
      disposeFilter = typeof dispose === 'function' ? dispose : null;
      if (!disposeFilter) {
        ctx.logger?.warn?.('[mir-adblock] addRequestFilter did not return a dispose function');
      }
    } catch (err) {
      supported = false;
      ctx.logger?.warn?.(`[mir-adblock] addRequestFilter failed: ${err?.message || err}`);
    }
  }
  controller.setSupported(supported);

  active = { store, controller, ctx, dataDir, supported };

  // Load the cached engine (or compile the bundled snapshot) before serving requests.
  try {
    await controller.init();
  } catch (err) {
    ctx.logger?.warn?.(`[mir-adblock] engine init failed: ${err?.message || err}`);
  }

  const buildState = async () => ({
    ...controller.getStatus(),
    proxy: readProxySummary(ctx),
    hookStats: readHookStats(ctx)
  });

  const pushState = async () => {
    try {
      ctx.ipc.send('adblock:changed', await buildState());
    } catch {
      // renderer may be gone
    }
  };

  // ---- IPC -----------------------------------------------------------------------
  ctx.ipc.registerHandler('adblock:state', wrap(async () => buildState()));

  ctx.ipc.registerHandler(
    'adblock:enabled',
    wrap(async (params = {}) => {
      store.setEnabled(params?.enabled !== false);
      store.flushStats();
      await pushState();
      return buildState();
    })
  );

  ctx.ipc.registerHandler(
    'adblock:refresh',
    wrap(async () => {
      const result = await controller.refresh({ force: true });
      await pushState();
      return { ...result, state: await buildState() };
    })
  );

  ctx.ipc.registerHandler(
    'adblock:source:set',
    wrap(async (params = {}) => {
      await controller.setSourceEnabled(String(params?.id || ''), params?.enabled !== false);
      await pushState();
      return buildState();
    })
  );

  ctx.ipc.registerHandler(
    'adblock:source:add',
    wrap(async (params = {}) => {
      const res = await controller.addSource({ url: params?.url, name: params?.name });
      await pushState();
      return { ...res, state: await buildState() };
    })
  );

  ctx.ipc.registerHandler(
    'adblock:source:remove',
    wrap(async (params = {}) => {
      const res = await controller.removeSource(String(params?.id || ''));
      await pushState();
      return { ...res, state: await buildState() };
    })
  );

  ctx.ipc.registerHandler(
    'adblock:rules:set',
    wrap(async (params = {}) => {
      const stats = await controller.setCustomRules({ text: params?.text, enabled: params?.enabled });
      await pushState();
      return { ...stats, state: await buildState() };
    })
  );

  ctx.ipc.registerHandler(
    'adblock:whitelist:add',
    wrap(async (params = {}) => {
      const res = store.addWhitelist(params?.host, { temporary: Boolean(params?.temporary) });
      await pushState();
      return { ...res, state: await buildState() };
    })
  );

  ctx.ipc.registerHandler(
    'adblock:whitelist:remove',
    wrap(async (host) => {
      const res = store.removeWhitelist(host);
      await pushState();
      return { ...res, state: await buildState() };
    })
  );

  ctx.ipc.registerHandler(
    'adblock:whitelist:clear-temp',
    wrap(async () => {
      store.clearSessionWhitelist();
      await pushState();
      return buildState();
    })
  );

  ctx.ipc.registerHandler(
    'adblock:stats:flush',
    wrap(async () => {
      store.flushStats();
      return store.getStats();
    })
  );

  // ---- timers (auto-disposed by MIR on teardown) ---------------------------------
  ctx.timers.setInterval(() => {
    try {
      store.flushStats();
    } catch {
      // never let a counter flush break the tick
    }
  }, STATS_FLUSH_MS);

  // Automatic rule refresh only makes sense when the hook exists: on an older MIR the
  // plugin blocks nothing, so we do NOT download ~4 MB of lists in the background.
  // A manual "update now" from the panel is still allowed (button stays enabled) so the
  // cache can be warmed before upgrading MIR.
  if (supported) {
    // Daily conditional refresh (ETag / If-Modified-Since keeps it cheap: 304s skip rebuild).
    ctx.timers.setInterval(() => {
      void controller
        .refresh({ force: false })
        .then(() => pushState())
        .catch((err) => ctx.logger?.warn?.(`[mir-adblock] scheduled refresh failed: ${err?.message || err}`));
    }, REFRESH_INTERVAL_MS);

    // First pass shortly after activation: only if the cache is missing or older than a day.
    ctx.timers.setTimeout(() => {
      void controller
        .refreshIfStale()
        .then((res) => {
          if (res && res.updated) return pushState();
        })
        .catch((err) => ctx.logger?.warn?.(`[mir-adblock] startup refresh failed: ${err?.message || err}`));
    }, STARTUP_REFRESH_DELAY_MS);
  } else {
    ctx.logger?.info?.(
      '[mir-adblock] request-filter hook unavailable — automatic rule refresh is disabled (manual update still works)'
    );
  }

  ctx.onDispose?.(() => {
    try {
      store.flushStats();
    } catch {
      // ignore
    }
    try {
      disposeFilter?.();
    } catch (err) {
      ctx.logger?.warn?.(`[mir-adblock] dispose filter failed: ${err?.message || err}`);
    }
    controller.stop();
    active = null;
  });

  ctx.logger?.info?.(
    `[mir-adblock] main plugin activated (dataDir=${dataDir}, hook=${supported ? 'yes' : 'unsupported'})`
  );
  return { dataDir, supported };
}

export async function deactivate() {
  try {
    active?.store?.flushStats();
  } catch {
    // ignore
  }
  active?.controller?.stop();
  active = null;
}

export function getActiveController() {
  return active?.controller || null;
}
