import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  AdblockStore,
  normalizeHost,
  hostMatches,
  isWhitelisted,
  normalizeConfig,
  normalizeStats,
  dayKey
} from '../src/shared/store.js';
import {
  buildEngine,
  deserializeEngine,
  serializeEngine,
  matchRequest,
  normalizeResourceType,
  countRules,
  pageUrlOf,
  analyzeFilterText
} from '../src/shared/engine.js';
import { BUILTIN_RULES, BUILTIN_RULE_COUNT } from '../src/shared/builtin-rules.js';
import {
  RULE_SOURCES,
  RULE_SOURCE_IDS,
  CUSTOM_SOURCE_ID_RE,
  MAX_CUSTOM_SOURCES,
  MAX_CUSTOM_RULES_BYTES,
  MAX_CUSTOM_RULES_LINES,
  allSources,
  customSourceIdFor,
  defaultSourceState,
  isPrivateHostname,
  normalizeCustomRulesText,
  normalizeCustomSources,
  normalizeSourceState,
  uniqueCustomSourceId,
  validateCustomRulesText,
  validateSourceUrl
} from '../src/shared/rules.js';
import { AdblockController } from '../src/main/controller.js';
import { activate, deactivate } from '../src/main/index.js';
import { resolveAdblockDataDir } from '../src/shared/paths.js';
import { t, setLocale } from '../src/renderer/i18n.js';

// ---------------------------------------------------------------- helpers

function makeKv(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (key) => data.get(key),
    set: (key, value) => {
      data.set(key, value);
    }
  };
}

const SAMPLE_FILTERS = [
  '! test list',
  '||doubleclick.net^',
  '||googlesyndication.com^$third-party',
  '||tracker.example.com/pixel.js',
  '@@||allowed.example.com^$script',
  '||ads.example.org^$image'
].join('\n');

// ---------------------------------------------------------------- host helpers

test('normalizeHost strips scheme, path, port and wildcard prefixes', () => {
  assert.equal(normalizeHost('https://Example.com:8080/ads?x=1'), 'example.com');
  assert.equal(normalizeHost('*.sub.example.com'), 'sub.example.com');
  assert.equal(normalizeHost('example.com'), 'example.com');
  assert.equal(normalizeHost('   '), '');
  assert.equal(normalizeHost('not a host'), '');
  assert.equal(normalizeHost('javascript:alert(1)'), '');
});

test('hostMatches matches exact host and subdomains only', () => {
  assert.equal(hostMatches('example.com', 'example.com'), true);
  assert.equal(hostMatches('ads.example.com', 'example.com'), true);
  assert.equal(hostMatches('notexample.com', 'example.com'), false);
  assert.equal(hostMatches('example.com', 'ads.example.com'), false);
});

test('isWhitelisted honours permanent and session lists', () => {
  const cfg = normalizeConfig({ whitelist: ['example.com'], sessionWhitelist: ['temp.org'] });
  assert.equal(isWhitelisted('sub.example.com', cfg), true);
  assert.equal(isWhitelisted('temp.org', cfg), true);
  assert.equal(isWhitelisted('other.net', cfg), false);
});

// ---------------------------------------------------------------- store

test('AdblockStore: defaults, toggle, whitelist and stats', () => {
  const kv = makeKv();
  let now = Date.UTC(2026, 11, 31, 10, 0, 0);
  const store = new AdblockStore({ kv, now: () => now });
  store.load();

  assert.equal(store.getConfig().enabled, true);
  assert.equal(store.getConfig().sources.easylist, true);
  assert.equal(store.getConfig().sources['easylist-china'], false);

  store.setEnabled(false);
  assert.equal(store.getConfig().enabled, false);
  assert.equal(kv.get('config').enabled, false);

  const added = store.addWhitelist('https://Example.com/ad', { temporary: true });
  assert.deepEqual(added, { host: 'example.com', added: true, temporary: true });
  assert.equal(store.listWhitelist().length, 1);
  assert.equal(store.listWhitelist()[0].temporary, true);

  assert.throws(() => store.addWhitelist('not a host'), /invalid-host/);
  const removed = store.removeWhitelist('example.com');
  assert.equal(removed.removed, true);
  assert.equal(store.listWhitelist().length, 0);

  // stats rollover on a new day
  store.bumpBlocked(3);
  store.flushStats();
  assert.equal(store.getStats().today, 3);
  assert.equal(store.getStats().total, 3);
  now += 24 * 60 * 60 * 1000;
  const next = store.getStats();
  assert.equal(next.today, 0);
  assert.equal(next.total, 3);
});

test('AdblockStore.load drops the session whitelist but keeps permanent entries', () => {
  const kv = makeKv({
    config: {
      enabled: true,
      sources: defaultSourceState(),
      whitelist: ['keep.example.com'],
      sessionWhitelist: ['temp.example.com']
    }
  });
  const store = new AdblockStore({ kv });
  store.load();
  assert.deepEqual(store.getConfig().whitelist, ['keep.example.com']);
  assert.deepEqual(store.getConfig().sessionWhitelist, []);
});

test('normalizeStats / dayKey behave across days', () => {
  const day1 = Date.UTC(2026, 0, 2, 3, 4, 5);
  const s = normalizeStats({ day: dayKey(day1), today: 7, total: 9 }, day1);
  assert.equal(s.today, 7);
  const s2 = normalizeStats({ day: dayKey(day1), today: 7, total: 9 }, day1 + 24 * 60 * 60 * 1000);
  assert.equal(s2.today, 0);
  assert.equal(s2.total, 9);
});

test('rule source state normalization keeps catalog order and defaults', () => {
  const state = normalizeSourceState({ easylist: false, bogus: true });
  assert.deepEqual(Object.keys(state), RULE_SOURCES.map((s) => s.id));
  assert.equal(state.easylist, false);
  assert.equal(state.easyprivacy, true);
  assert.equal('bogus' in state, false);
});

// ---------------------------------------------------------------- engine

test('engine blocks a matched ad request and lets normal requests through', () => {
  const engine = buildEngine(SAMPLE_FILTERS);

  const blocked = matchRequest(engine, {
    url: 'https://doubleclick.net/ad.js',
    resourceType: 'script',
    sourceUrl: 'https://news.example.com/article'
  });
  assert.equal(blocked.block, true);

  const allowed = matchRequest(engine, {
    url: 'https://news.example.com/logo.png',
    resourceType: 'image',
    sourceUrl: 'https://news.example.com/'
  });
  assert.equal(allowed.block, false);

  // $third-party on googlesyndication: same-site source is not third party
  const firstParty = matchRequest(engine, {
    url: 'https://googlesyndication.com/x.js',
    resourceType: 'script',
    sourceUrl: 'https://googlesyndication.com/page'
  });
  assert.equal(firstParty.block, false);
  const thirdParty = matchRequest(engine, {
    url: 'https://googlesyndication.com/x.js',
    resourceType: 'script',
    sourceUrl: 'https://news.example.com/page'
  });
  assert.equal(thirdParty.block, true);

  // type-scoped rule: ||ads.example.org^$image
  assert.equal(
    matchRequest(engine, { url: 'https://ads.example.org/banner.png', resourceType: 'image' }).block,
    true
  );
  assert.equal(
    matchRequest(engine, { url: 'https://ads.example.org/banner.png', resourceType: 'script' }).block,
    false
  );

  // path-scoped rule
  assert.equal(
    matchRequest(engine, { url: 'https://tracker.example.com/pixel.js', resourceType: 'script' }).block,
    true
  );
  assert.equal(
    matchRequest(engine, { url: 'https://tracker.example.com/app.js', resourceType: 'script' }).block,
    false
  );
});

test('engine honours @@ exception filters', () => {
  const engine = buildEngine(SAMPLE_FILTERS);
  // @@||allowed.example.com^$script does not match doubleclick.net, so a real exception test:
  const engine2 = buildEngine('||example.com^$script\n@@||safe.example.com^$script');
  assert.equal(matchRequest(engine2, { url: 'https://ads.example.com/a.js', resourceType: 'script' }).block, true);
  assert.equal(matchRequest(engine2, { url: 'https://safe.example.com/a.js', resourceType: 'script' }).block, false);
  // sanity: first engine is usable too
  assert.equal(countRules(engine).total > 0, true);
});

test('serialize / deserialize round-trip keeps matching behaviour', () => {
  const engine = buildEngine(SAMPLE_FILTERS);
  const bytes = serializeEngine(engine);
  assert.equal(bytes instanceof Uint8Array, true);
  const restored = deserializeEngine(bytes);
  assert.equal(
    matchRequest(restored, { url: 'https://doubleclick.net/ad.js', resourceType: 'script' }).block,
    true
  );
  assert.equal(
    matchRequest(restored, { url: 'https://example.com/', resourceType: 'document' }).block,
    false
  );
});

test('normalizeResourceType maps Chromium types', () => {
  assert.equal(normalizeResourceType('main_frame'), 'main_frame');
  assert.equal(normalizeResourceType('xmlhttprequest'), 'xmlhttprequest');
  assert.equal(normalizeResourceType('subFrame'), 'sub_frame');
  assert.equal(normalizeResourceType('weird'), 'other');
  assert.equal(normalizeResourceType(undefined), 'other');
});

test('bundled snapshot is small but blocks common ad hosts', () => {
  assert.equal(BUILTIN_RULE_COUNT > 100, true);
  assert.equal(BUILTIN_RULES.length < 32 * 1024, true);
  const engine = buildEngine(BUILTIN_RULES);
  assert.equal(
    matchRequest(engine, {
      url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
      resourceType: 'script',
      sourceUrl: 'https://news.example.com/'
    }).block,
    true
  );
  assert.equal(
    matchRequest(engine, {
      url: 'https://hm.baidu.com/hm.js?abc',
      resourceType: 'script',
      sourceUrl: 'https://news.example.com/'
    }).block,
    true
  );
  assert.equal(
    matchRequest(engine, {
      url: 'https://news.example.com/app.js',
      resourceType: 'script',
      sourceUrl: 'https://news.example.com/'
    }).block,
    false
  );
});

// ---------------------------------------------------------------- controller

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mir-adblock-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function fakeResponse(body, { status = 200, headers = {} } = {}) {
  return {
    status,
    headers: {
      get: (name) => {
        const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
        return key ? headers[key] : null;
      }
    },
    text: async () => body
  };
}

test('controller: unsupported MIR never blocks', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const controller = new AdblockController({ store, dataDir: dir });
    await controller.init();
    assert.equal(controller.getStatus().supported, false);
    assert.equal(
      controller.handleRequest({ url: 'https://doubleclick.net/ad.js', resourceType: 'script' }),
      undefined
    );
  });
});

test('controller: enabled switch, whitelist and block counting', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const controller = new AdblockController({ store, dataDir: dir });
    await controller.init();
    controller.setSupported(true);

    const adRequest = {
      url: 'https://doubleclick.net/ad.js',
      resourceType: 'script',
      sourceUrl: 'https://news.example.com/article'
    };

    assert.equal(controller.handleRequest(adRequest), 'block');
    assert.equal(store.getStats().today, 1);

    // not an ad
    assert.equal(
      controller.handleRequest({ url: 'https://news.example.com/app.js', resourceType: 'script' }),
      undefined
    );

    // page whitelisted (subdomain entry) → allowed
    store.addWhitelist('example.com');
    assert.equal(controller.handleRequest(adRequest), undefined);
    assert.equal(store.getStats().today, 1);

    // removing the whitelist blocks again
    store.removeWhitelist('example.com');
    assert.equal(controller.handleRequest(adRequest), 'block');
    assert.equal(store.getStats().today, 2);

    // master switch off → nothing blocked
    store.setEnabled(false);
    assert.equal(controller.handleRequest(adRequest), undefined);
    store.setEnabled(true);

    // request host whitelisted directly
    store.addWhitelist('doubleclick.net', { temporary: true });
    assert.equal(controller.handleRequest(adRequest), undefined);

    // non-http(s) and junk details are ignored
    assert.equal(controller.handleRequest({ url: 'chrome-extension://abc/x.js' }), undefined);
    assert.equal(controller.handleRequest({}), undefined);
    assert.equal(controller.handleRequest(null), undefined);
  });
});

test('controller: refresh downloads lists, caches engine, honours 304', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    // only easylist enabled for the test
    store.saveConfig({ sources: { ...store.getConfig().sources, easylist: true, easyprivacy: false, 'peter-lowe': false, 'easylist-china': false, 'ublock-filters': false, 'ublock-privacy': false } });

    let calls = 0;
    const fetchImpl = async (url, init) => {
      calls += 1;
      assert.match(url, /^https:\/\//);
      if (init?.headers?.['If-None-Match'] === '"v1"') {
        return fakeResponse('', { status: 304 });
      }
      return fakeResponse(SAMPLE_FILTERS, { status: 200, headers: { ETag: '"v1"', 'Last-Modified': 'Wed, 31 Dec 2026 00:00:00 GMT' } });
    };

    const controller = new AdblockController({ store, dataDir: dir, fetchImpl });
    await controller.init();
    controller.setSupported(true);
    assert.equal(controller.getStatus().engine.builtin, true);

    const first = await controller.refresh({ force: true });
    assert.equal(first.updated, true);
    assert.equal(first.builtin, false);
    assert.equal(calls, 1);
    assert.equal(existsSync(join(dir, 'engine.bin')), true);
    assert.equal(existsSync(join(dir, 'sources', 'easylist.txt')), true);
    assert.equal(
      controller.handleRequest({ url: 'https://doubleclick.net/ad.js', resourceType: 'script' }),
      'block'
    );

    const meta = JSON.parse(await readFile(join(dir, 'engine-meta.json'), 'utf8'));
    assert.equal(meta.sources.easylist.etag, '"v1"');
    assert.equal(meta.builtin, false);

    // second refresh sends If-None-Match and skips the rebuild on 304
    const second = await controller.refresh({ force: false });
    assert.equal(calls, 2);
    assert.equal(second.updated, false);
    assert.equal(controller.handleRequest({ url: 'https://doubleclick.net/ad.js', resourceType: 'script' }), 'block');

    // a fresh controller restores the engine from cache (no fetch needed)
    const store2 = new AdblockStore({ kv: makeKv() });
    store2.load();
    const controller2 = new AdblockController({ store: store2, dataDir: dir, fetchImpl });
    await controller2.init();
    controller2.setSupported(true);
    assert.equal(controller2.getStatus().engine.builtin, false);
    assert.equal(
      controller2.handleRequest({ url: 'https://doubleclick.net/ad.js', resourceType: 'script' }),
      'block'
    );
  });
});

test('controller: failed refresh keeps the previous engine and records the error', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const fetchImpl = async () => {
      throw new Error('network down');
    };
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl });
    await controller.init();
    controller.setSupported(true);

    const res = await controller.refresh({ force: true });
    assert.equal(res.updated, false);
    assert.equal(res.builtin, true);
    assert.match(String(res.error), /network down/);
    // bundled snapshot still blocks
    assert.equal(
      controller.handleRequest({ url: 'https://doubleclick.net/ad.js', resourceType: 'script' }),
      'block'
    );
    const status = controller.getStatus();
    assert.equal(status.engine.builtin, true);
    assert.equal(status.sources.every((s) => s.fetchedAt === null), true);
  });
});

test('controller: enabling a source fetches it when no cached text exists', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    // nothing enabled yet except defaults; turn everything off first
    store.saveConfig({
      sources: { easylist: false, easyprivacy: false, 'peter-lowe': false, 'easylist-china': false, 'ublock-filters': false, 'ublock-privacy': false }
    });
    let fetched = 0;
    const fetchImpl = async () => {
      fetched += 1;
      return fakeResponse('||ads.example.net^', { status: 200, headers: { ETag: '"e1"' } });
    };
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl });
    await controller.init();
    controller.setSupported(true);

    const status = await controller.setSourceEnabled('easylist-china', true);
    assert.equal(fetched, 1);
    assert.equal(status.sources.find((s) => s.id === 'easylist-china').enabled, true);
    assert.equal(status.engine.builtin, false);
    assert.equal(
      controller.handleRequest({ url: 'https://ads.example.net/x.js', resourceType: 'script' }),
      'block'
    );

    // disabling it rebuilds from the remaining (empty) cache → back to the snapshot
    const after = await controller.setSourceEnabled('easylist-china', false);
    assert.equal(after.engine.builtin, true);
  });
});

test('resolveAdblockDataDir honours env override and userData', () => {
  assert.equal(
    resolveAdblockDataDir({ env: { MIR_ADBLOCK_DATA_DIR: '/tmp/x' }, userData: '/u', home: '/h' }),
    '/tmp/x'
  );
  assert.equal(
    resolveAdblockDataDir({ env: {}, userData: '/u', home: '/h' }),
    join('/u', 'plugin-data', 'mir-adblock')
  );
  assert.equal(
    resolveAdblockDataDir({ env: {}, userData: '', home: '/h' }),
    join('/h', '.mir', 'plugin-data', 'mir-adblock')
  );
});

test('controller writes only expected files into the data dir', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const controller = new AdblockController({
      store,
      dataDir: dir,
      fetchImpl: async () => fakeResponse(SAMPLE_FILTERS, { status: 200 })
    });
    await controller.init();
    await controller.refresh({ force: true });
    const entries = (await readdir(dir)).sort();
    assert.deepEqual(entries, ['engine-meta.json', 'engine.bin', 'sources']);
  });
});

// ---------------------------------------------------------------- P1: frameUrl

test('pageUrlOf prefers frameUrl, then sourceUrl / referrer / initiator', () => {
  assert.equal(pageUrlOf({ frameUrl: 'https://a.example.com/', referrer: 'https://b.example.com/' }), 'https://a.example.com/');
  assert.equal(pageUrlOf({ sourceUrl: 'https://b.example.com/' }), 'https://b.example.com/');
  assert.equal(pageUrlOf({ referrer: 'https://c.example.com/' }), 'https://c.example.com/');
  assert.equal(pageUrlOf({ initiator: 'https://d.example.com/' }), 'https://d.example.com/');
  assert.equal(pageUrlOf({}), '');
  assert.equal(pageUrlOf(null), '');
  // frameUrl wins over the other keys (MIR fills it with details.referrer || frame.url)
  assert.equal(
    pageUrlOf({ frameUrl: 'https://page.example.com/', sourceUrl: 'https://old.example.com/', referrer: 'https://r.example.com/' }),
    'https://page.example.com/'
  );
});

test('engine: $third-party and $domain= rules match through frameUrl', () => {
  const engine = buildEngine(
    ['||tracker.example.net^$third-party', '||ads.example.org^$domain=news.example.com'].join('\n')
  );

  // real hook shape: url / resourceType / webContentsId / tabId / frameUrl
  const thirdParty = matchRequest(engine, {
    url: 'https://tracker.example.net/t.js',
    resourceType: 'script',
    webContentsId: 12,
    tabId: 3,
    frameUrl: 'https://news.example.com/article'
  });
  assert.equal(thirdParty.block, true);

  // same-site frameUrl → not third party → allowed
  const firstParty = matchRequest(engine, {
    url: 'https://tracker.example.net/t.js',
    resourceType: 'script',
    webContentsId: 12,
    tabId: 3,
    frameUrl: 'https://tracker.example.net/page'
  });
  assert.equal(firstParty.block, false);

  // $domain= only applies on the listed page, which we only know via frameUrl
  assert.equal(
    matchRequest(engine, {
      url: 'https://ads.example.org/banner.js',
      resourceType: 'script',
      webContentsId: 12,
      tabId: 3,
      frameUrl: 'https://news.example.com/article'
    }).block,
    true
  );
  assert.equal(
    matchRequest(engine, {
      url: 'https://ads.example.org/banner.js',
      resourceType: 'script',
      webContentsId: 12,
      tabId: 3,
      frameUrl: 'https://other.example.com/article'
    }).block,
    false
  );
});

test('controller: page-domain whitelist works with the real hook shape (frameUrl only)', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const controller = new AdblockController({ store, dataDir: dir });
    await controller.init();
    controller.setSupported(true);

    const details = {
      url: 'https://doubleclick.net/ad.js',
      resourceType: 'script',
      webContentsId: 12,
      tabId: 3,
      frameUrl: 'https://news.example.com/article'
    };

    assert.equal(controller.handleRequest(details), 'block');

    // allowlisting the PAGE domain (only present in frameUrl) must let the request through
    store.addWhitelist('news.example.com');
    assert.equal(controller.handleRequest(details), undefined);
    assert.equal(store.getStats().today, 1);

    store.removeWhitelist('news.example.com');
    assert.equal(controller.handleRequest(details), 'block');
    assert.equal(store.getStats().today, 2);

    // a frameUrl that is NOT allowlisted still blocks
    store.addWhitelist('other.example.com');
    assert.equal(controller.handleRequest(details), 'block');
  });
});

// ---------------------------------------------------------------- P2: size cap / tmp / mutex

function streamResponse(chunks, { headers = {} } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  let cancelled = false;
  return {
    status: 200,
    headers: {
      get: (name) => {
        const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
        return key ? headers[key] : null;
      }
    },
    body: {
      getReader: () => ({
        read: async () => {
          if (cancelled || index >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: encoder.encode(chunks[index++]) };
        },
        cancel: async () => {
          cancelled = true;
          return true;
        },
        releaseLock: () => {}
      })
    },
    get cancelled() {
      return cancelled;
    },
    text: async () => {
      throw new Error('streaming path should be used');
    }
  };
}

test('fetchSource: Content-Length over the cap aborts before reading the body', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    let aborted = false;
    let readCalled = false;
    const fetchImpl = async () => ({
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(64 * 1024 * 1024) : null) },
      body: {
        getReader: () => {
          readCalled = true;
          return { read: async () => ({ done: true }), cancel: async () => {}, releaseLock: () => {} };
        }
      },
      text: async () => {
        readCalled = true;
        return 'x';
      }
    });
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl });
    await controller.init();
    // spy on the abort signal
    const originalFetch = controller.fetchImpl;
    controller.fetchImpl = (url, init) => {
      init.signal?.addEventListener?.('abort', () => {
        aborted = true;
      });
      return originalFetch(url, init);
    };
    const res = await controller.refresh({ force: true });
    assert.equal(readCalled, false, 'body must not be read when Content-Length exceeds the cap');
    assert.equal(aborted, true, 'the request should be aborted on over-limit Content-Length');
    assert.match(JSON.stringify(res.sources), /response too large/);
  });
});

test('fetchSource: streamed body is cancelled once it crosses the byte cap', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    // 33 chunks of 1 MB each → crosses the 32 MB cap while streaming
    const big = 'a'.repeat(1024 * 1024);
    const chunks = Array.from({ length: 33 }, () => big);
    const resObj = streamResponse(chunks, { headers: {} });
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl: async () => resObj });
    await controller.init();
    const res = await controller.refresh({ force: true });
    assert.equal(resObj.cancelled, true, 'stream should be cancelled after crossing the cap');
    assert.match(JSON.stringify(res.sources), /response too large/);
    // nothing cached for the oversized source
    assert.equal(existsSync(join(dir, 'sources', 'easylist.txt')), false);
  });
});

test('setSourceEnabled shares the exclusive queue with refresh (no concurrent rebuilds)', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const order = [];
    let releaseFetch;
    const gate = new Promise((r) => {
      releaseFetch = r;
    });
    const fetchImpl = async () => {
      order.push('fetch-start');
      await gate;
      order.push('fetch-end');
      return fakeResponse(SAMPLE_FILTERS, { status: 200 });
    };
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl });
    await controller.init();

    const refreshPromise = controller.refresh({ force: true });
    // starts the fetch and then blocks inside the exclusive queue
    await new Promise((r) => setTimeout(r, 10));
    const togglePromise = controller.setSourceEnabled('easylist-china', false);
    // the toggle must not start before the refresh finishes
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(order, ['fetch-start']);

    releaseFetch();
    const [refreshRes, toggleStatus] = await Promise.all([refreshPromise, togglePromise]);
    assert.equal(refreshRes.updated, true);
    // 3 enabled sources → 3 fetches, all from the refresh; the toggle added none
    assert.deepEqual(order, [
      'fetch-start',
      'fetch-end',
      'fetch-start',
      'fetch-end',
      'fetch-start',
      'fetch-end'
    ]);
    assert.equal(toggleStatus.sources.find((s) => s.id === 'easylist-china').enabled, false);
    assert.equal(toggleStatus.engine.builtin, false);

    // no leftover temp files from concurrent writes
    const rootEntries = await readdir(dir);
    assert.equal(rootEntries.some((name) => name.endsWith('.tmp')), false);
    const sourceEntries = await readdir(join(dir, 'sources'));
    assert.equal(sourceEntries.some((name) => name.endsWith('.tmp')), false);
  });
});

// ---------------------------------------------------------------- P2/P3: main entry integration

function makeMockCtx(dir, { withHook = true, hookStatsKey = 'mir-adblock' } = {}) {
  const kv = new Map();
  const handlers = new Map();
  const logs = [];
  const timers = { intervals: [], timeouts: [] };
  const disposers = [];
  let filter = null;
  const ctx = {
    pluginId: 'mir-adblock',
    version: '0.1.0',
    store: { get: (k) => kv.get(k), set: (k, v) => kv.set(k, v), delete: (k) => kv.delete(k) },
    paths: { userData: dir, home: dir, pluginsDir: dir, pluginDir: dir },
    logger: {
      info: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(`WARN ${a.join(' ')}`),
      error: (...a) => logs.push(`ERR ${a.join(' ')}`)
    },
    timers: {
      setTimeout: (fn, ms) => {
        timers.timeouts.push(ms);
        return { unref: () => {} };
      },
      clearTimeout: () => {},
      setInterval: (fn, ms) => {
        timers.intervals.push(ms);
        return { unref: () => {} };
      },
      clearInterval: () => {}
    },
    ipc: { registerHandler: (ch, fn) => handlers.set(ch, fn), registerOn: () => {}, send: () => {} },
    browser: withHook
      ? {
          addRequestFilter: (reg) => {
            filter = reg;
            return () => {
              filter = null;
            };
          },
          getRequestFilterStats: () => ({ blocked: { [hookStatsKey]: 7 }, evaluated: 42 }),
          getProxyConfig: () => ({ mode: 'system', protocol: 'http', host: '', bypass: '' })
        }
      : {},
    onDispose: (fn) => disposers.push(fn),
    require: () => {
      throw new Error('no electron in unit test');
    },
    shell: {},
    assistant: {},
    notify: () => {}
  };
  return {
    ctx,
    handlers,
    logs,
    timers,
    disposers,
    get filter() {
      return filter;
    }
  };
}

test('main entry: hookStats reads the manifest-id key and logs the global-fetch fallback', async () => {
  await withTempDir(async (dir) => {
    process.env.MIR_ADBLOCK_DATA_DIR = dir;
    const mock = makeMockCtx(dir);
    const res = await activate(mock.ctx);
    assert.equal(res.supported, true);

    const state = await mock.handlers.get('adblock:state')();
    assert.equal(state.ok, true);
    assert.equal(state.data.hookStats.blockedByThisPlugin, 7);
    assert.equal(state.data.hookStats.evaluated, 42);

    // the fallback fetch is announced (not silent) so proxy bypass is diagnosable
    assert.equal(
      mock.logs.some((line) => line.includes('NOT the session network stack')),
      true
    );
    // hook registered with the contract shape
    assert.equal(mock.filter.id, 'adblock');
    assert.deepEqual(mock.filter.urls, ['*://*/*']);
    // automatic refresh scheduled when the hook exists: stats interval + daily interval + startup timeout
    assert.equal(mock.timers.intervals.length, 2);
    assert.equal(mock.timers.timeouts.length, 1);

    mock.disposers.forEach((fn) => fn());
    await deactivate();
    assert.equal(mock.filter, null);
    delete process.env.MIR_ADBLOCK_DATA_DIR;
  });
});

test('main entry: unsupported MIR schedules no automatic refresh but still allows manual update', async () => {
  await withTempDir(async (dir) => {
    process.env.MIR_ADBLOCK_DATA_DIR = dir;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    try {
      const mock = makeMockCtx(dir, { withHook: false });
      const res = await activate(mock.ctx);
      assert.equal(res.supported, false);
      // only the stats-flush interval is registered (no daily refresh, no startup refresh)
      assert.equal(mock.timers.intervals.length, 1);
      assert.equal(mock.timers.timeouts.length, 0);
      assert.equal(
        mock.logs.some((line) => line.includes('automatic rule refresh is disabled')),
        true
      );
      // manual refresh is still wired: it fails per-source (offline) but reports instead of throwing
      const manual = await mock.handlers.get('adblock:refresh')();
      assert.equal(manual.ok, true);
      assert.equal(manual.data.sources.every((s) => Boolean(s.error)), true);
      const state = await mock.handlers.get('adblock:state')();
      assert.equal(state.data.supported, false);

      mock.disposers.forEach((fn) => fn());
      await deactivate();
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.MIR_ADBLOCK_DATA_DIR;
    }
  });
});

test('normalizeResourceType maps Electron cspReport', () => {
  assert.equal(normalizeResourceType('cspReport'), 'csp_report');
  assert.equal(normalizeResourceType('csp_report'), 'csp_report');
});

test('i18n: error / rule-count lines keep punctuation inside the locale table', () => {
  setLocale('zh-CN');
  assert.equal(t('lastErrorLine', { error: 'boom' }), '上次错误：boom');
  assert.equal(t('ruleCountLine', { total: '10', network: '8' }), '10（网络规则 8）');
  assert.equal(t('sourceErrorText', { error: 'HTTP 500' }), '失败：HTTP 500');
  setLocale('en');
  assert.equal(t('lastErrorLine', { error: 'boom' }), 'Last error: boom');
  assert.equal(t('ruleCountLine', { total: '10', network: '8' }), '10 (network: 8)');
  assert.equal(t('sourceErrorText', { error: 'HTTP 500' }), 'failed: HTTP 500');
  // no full-width CJK punctuation leaks into the English strings
  for (const key of ['lastErrorLine', 'ruleCountLine', 'sourceErrorText']) {
    assert.equal(/[：（），。]/.test(t(key, { error: 'x', total: '1', network: '1' })), false, key);
  }
  setLocale(null);
});

// ---------------------------------------------------------------- custom sources

test('validateSourceUrl accepts public http(s) lists and rejects everything else', () => {
  assert.deepEqual(validateSourceUrl('https://easylist.to/easylist/easylist.txt'), {
    ok: true,
    url: 'https://easylist.to/easylist/easylist.txt'
  });
  assert.equal(validateSourceUrl('http://example.com/list.txt').ok, true);
  assert.equal(validateSourceUrl('  https://example.com/a.txt  ').ok, true);
  // A public FQDN trailing dot is normalised to the bare host (stable id / dedupe), not rejected.
  assert.deepEqual(validateSourceUrl('https://example.com./list.txt'), {
    ok: true,
    url: 'https://example.com/list.txt'
  });

  const rejected = [
    '',
    '   ',
    'not a url',
    'file:///etc/passwd',
    'data:text/plain,||ads.example.com^',
    'javascript:alert(1)',
    'ftp://example.com/list.txt',
    'http://localhost/list.txt',
    'http://sub.localhost/list.txt',
    'http://127.0.0.1/list.txt',
    'http://127.1.2.3/list.txt',
    'http://10.0.0.5/list.txt',
    'http://172.20.1.1/list.txt',
    'http://192.168.1.9/list.txt',
    'http://169.254.1.1/list.txt',
    'http://100.64.0.1/list.txt',
    'http://[::1]/list.txt',
    'http://intranet/list.txt',
    'http://printer.local/list.txt',
    // trailing-dot FQDNs must not bypass the private-host check
    'http://localhost./x.txt',
    'http://sub.localhost./x',
    'http://foo.local./x',
    'http://printer.local./x',
    'http://intranet./x',
    'http://127.0.0.1./x',
    'http://foo..com/x',
    'http://.example.com/x',
    'https://user:pass@example.com/list.txt',
    'https://example.com/has space.txt',
    `https://example.com/${'a'.repeat(2100)}`
  ];
  for (const url of rejected) {
    assert.deepEqual(validateSourceUrl(url), { ok: false, error: 'invalid-url' }, url);
  }
  assert.equal(isPrivateHostname('example.com'), false);
  assert.equal(isPrivateHostname('8.8.8.8'), false);
  assert.equal(isPrivateHostname('0.0.0.0'), true);
  assert.equal(isPrivateHostname('localhost.'), true);
  assert.equal(isPrivateHostname('SUB.LOCALHOST.'), true);
  assert.equal(isPrivateHostname('foo.local.'), true);
  assert.equal(isPrivateHostname('intranet.'), true);
  assert.equal(isPrivateHostname('example.com.'), false);
  assert.equal(isPrivateHostname('foo..com'), true);
});

test('custom source ids are generated in a safe charset and stay stable per URL', () => {
  const url = 'https://example.com/list.txt';
  const id = customSourceIdFor(url);
  assert.match(id, CUSTOM_SOURCE_ID_RE);
  assert.equal(id, customSourceIdFor(url));
  assert.notEqual(id, customSourceIdFor('https://example.com/other.txt'));
  // collision → deterministic suffix
  const used = new Set([id]);
  const next = uniqueCustomSourceId(url, used);
  assert.match(next, CUSTOM_SOURCE_ID_RE);
  assert.notEqual(next, id);
  assert.equal(CUSTOM_SOURCE_ID_RE.test('../../evil'), false);
  assert.equal(CUSTOM_SOURCE_ID_RE.test('c_with space'), false);
});

test('normalizeCustomSources drops invalid urls, dedupes and repairs ids', () => {
  const out = normalizeCustomSources([
    { id: 'c_good', url: 'https://example.com/a.txt', name: 'Mine', enabled: true },
    { id: 'c_good', url: 'https://example.com/b.txt' }, // duplicate id → regenerated
    { id: 'c_dup', url: 'https://example.com/a.txt' }, // duplicate url → dropped
    { id: 'c_bad', url: 'file:///etc/passwd' },
    { id: '../../evil', url: 'https://example.org/list.txt', enabled: false },
    'nonsense'
  ]);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], { id: 'c_good', name: 'Mine', url: 'https://example.com/a.txt', enabled: true });
  assert.notEqual(out[1].id, 'c_good');
  assert.match(out[1].id, CUSTOM_SOURCE_ID_RE);
  assert.equal(out[1].name, 'example.com');
  assert.equal(out[2].enabled, false);
  assert.match(out[2].id, CUSTOM_SOURCE_ID_RE);
  // cap at MAX_CUSTOM_SOURCES
  const many = Array.from({ length: MAX_CUSTOM_SOURCES + 5 }, (_, i) => ({
    url: `https://example.com/list-${i}.txt`
  }));
  assert.equal(normalizeCustomSources(many).length, MAX_CUSTOM_SOURCES);
  assert.deepEqual(normalizeCustomSources(null), []);
});

test('normalizeConfig keeps customSources / customRules across saveConfig and migrates old data', () => {
  // Old store payload (no new fields) → defaults filled, built-in toggles kept.
  const old = normalizeConfig({ enabled: false, sources: { easylist: false }, whitelist: ['a.com'] });
  assert.equal(old.enabled, false);
  assert.equal(old.sources.easylist, false);
  assert.equal(old.sources.easyprivacy, true);
  assert.deepEqual(old.customSources, []);
  assert.equal(old.customRules, '');
  assert.equal(old.customRulesEnabled, false);
  assert.deepEqual(old.whitelist, ['a.com']);
  // Unknown keys (including bogus source toggles) are still dropped.
  assert.deepEqual(Object.keys(normalizeSourceState({ easylist: false, bogus: true })), RULE_SOURCE_IDS);

  const store = new AdblockStore({ kv: makeKv() });
  store.load();
  const { source } = store.addCustomSource({ url: 'https://example.com/list.txt', name: 'Mine' });
  store.setCustomRules({ text: '||ads.example.com^', enabled: true });
  // Every other write path goes through saveConfig → normalizeConfig; nothing may be wiped.
  store.setEnabled(false);
  store.setEnabled(true);
  store.addWhitelist('example.com');
  store.setSourceEnabled('easylist', false);
  store.setSourceEnabled(source.id, false);
  const cfg = store.getConfig();
  assert.equal(cfg.customSources.length, 1);
  assert.equal(cfg.customSources[0].id, source.id);
  assert.equal(cfg.customSources[0].enabled, false);
  assert.equal(cfg.customRulesEnabled, true);
  assert.equal(cfg.customRules, '||ads.example.com^');
  assert.deepEqual(cfg.whitelist, ['example.com']);
  assert.equal(cfg.sources.easylist, false);
});

test('store.addCustomSource rejects invalid / duplicate / over-limit urls', () => {
  const store = new AdblockStore({ kv: makeKv() });
  store.load();
  assert.throws(() => store.addCustomSource({ url: 'file:///etc/passwd' }), /invalid-url/);
  assert.throws(() => store.addCustomSource({ url: '' }), /invalid-url/);
  const { source } = store.addCustomSource({ url: 'https://example.com/list.txt', id: '../../evil' });
  assert.match(source.id, CUSTOM_SOURCE_ID_RE);
  assert.equal(source.enabled, true);
  assert.throws(() => store.addCustomSource({ url: 'https://example.com/list.txt' }), /duplicate-url/);
  for (let i = 1; i < MAX_CUSTOM_SOURCES; i += 1) {
    store.addCustomSource({ url: `https://example.com/list-${i}.txt` });
  }
  assert.equal(store.getConfig().customSources.length, MAX_CUSTOM_SOURCES);
  assert.throws(() => store.addCustomSource({ url: 'https://example.com/one-too-many.txt' }), /too-many-sources/);
  assert.equal(store.removeCustomSource(source.id).removed, true);
  assert.equal(store.removeCustomSource(source.id).removed, false);
  assert.equal(store.getConfig().customSources.length, MAX_CUSTOM_SOURCES - 1);
  assert.throws(() => store.setSourceEnabled('c_missing', true), /unknown-source/);
});

test('allSources merges built-ins and custom sources with resolved enabled flags', () => {
  const cfg = normalizeConfig({
    sources: { easylist: false },
    customSources: [{ url: 'https://example.com/list.txt', name: 'Custom', enabled: true }]
  });
  const merged = allSources(cfg);
  assert.equal(merged.length, RULE_SOURCE_IDS.length + 1);
  assert.equal(merged[0].custom, false);
  assert.equal(merged[0].enabled, false);
  const custom = merged.find((s) => s.custom);
  assert.equal(custom.name, 'Custom');
  assert.equal(custom.url, 'https://example.com/list.txt');
  assert.equal(custom.enabled, true);
  // `allSources()` is a main-process helper (it carries urls); getStatus() strips them later.
  assert.equal(typeof merged[0].url, 'string');
  assert.equal(normalizeConfig(null).customSources.length, 0);
});

test('controller: add / remove custom source lifecycle (cache file, meta, engine)', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    store.saveConfig({
      sources: { ...defaultSourceState(), easylist: false, easyprivacy: false, 'peter-lowe': false }
    });
    const fetched = [];
    const fetchImpl = async (url) => {
      fetched.push(url);
      return fakeResponse('||custom-ads.example.com^', { status: 200, headers: { ETag: '"c1"' } });
    };
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl });
    await controller.init();
    controller.setSupported(true);

    const added = await controller.addSource({ url: 'https://example.com/list.txt', name: 'My list' });
    assert.equal(added.added, true);
    assert.match(added.id, CUSTOM_SOURCE_ID_RE);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0], 'https://example.com/list.txt');
    assert.equal(existsSync(join(dir, 'sources', `${added.id}.txt`)), true);

    // fresh status: custom source carries url/host, built-in sources never do
    const status = controller.getStatus();
    const custom = status.sources.find((s) => s.id === added.id);
    assert.equal(custom.custom, true);
    assert.equal(custom.url, 'https://example.com/list.txt');
    assert.equal(custom.host, 'example.com');
    assert.equal(custom.enabled, true);
    assert.equal(custom.bytes, '||custom-ads.example.com^'.length);
    assert.equal(status.sources.filter((s) => !s.custom).every((s) => !('url' in s)), true);
    assert.equal(status.engine.builtin, false);
    assert.equal(
      controller.handleRequest({ url: 'https://custom-ads.example.com/a.js', resourceType: 'script' }),
      'block'
    );

    const meta = JSON.parse(await readFile(join(dir, 'engine-meta.json'), 'utf8'));
    assert.equal(meta.sources[added.id].etag, '"c1"');

    // duplicate + invalid urls are rejected with explicit codes
    await assert.rejects(() => controller.addSource({ url: 'https://example.com/list.txt' }), /duplicate-url/);
    await assert.rejects(() => controller.addSource({ url: 'http://127.0.0.1/x.txt' }), /invalid-url/);

    // removing deletes config entry, cache file and meta row, then recompiles
    const removed = await controller.removeSource(added.id);
    assert.deepEqual(removed, { id: added.id, removed: true });
    assert.equal(existsSync(join(dir, 'sources', `${added.id}.txt`)), false);
    assert.equal(store.getConfig().customSources.length, 0);
    const metaAfter = JSON.parse(await readFile(join(dir, 'engine-meta.json'), 'utf8'));
    assert.equal('sources' in metaAfter.sources && added.id in metaAfter.sources, false);
    assert.equal(controller.getStatus().engine.builtin, true);
    assert.equal(
      controller.handleRequest({ url: 'https://custom-ads.example.com/a.js', resourceType: 'script' }),
      undefined
    );
  });
});

test('controller: addSource keeps the source but reports the download error', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const controller = new AdblockController({
      store,
      dataDir: dir,
      fetchImpl: async () => {
        throw new Error('network down');
      }
    });
    await controller.init();
    const added = await controller.addSource({ url: 'https://example.com/list.txt' });
    assert.equal(added.added, true);
    assert.match(added.id, CUSTOM_SOURCE_ID_RE);
    assert.match(String(added.error), /network down/);
    // the source stays in the list, enabled, with the error surfaced for the panel
    const row = controller.getStatus().sources.find((s) => s.id === added.id);
    assert.equal(row.enabled, true);
    assert.match(String(row.error), /network down/);
    // no cache file was written for the failed download
    assert.equal(existsSync(join(dir, 'sources', `${added.id}.txt`)), false);

    // HTTP error status (non-2xx) is reported the same way
    const store2 = new AdblockStore({ kv: makeKv() });
    store2.load();
    const controller2 = new AdblockController({
      store: store2,
      dataDir: join(dir, 'second'),
      fetchImpl: async () => fakeResponse('nope', { status: 404 })
    });
    await controller2.init();
    const added2 = await controller2.addSource({ url: 'https://example.com/other.txt' });
    assert.equal(added2.added, true);
    assert.equal(added2.error, 'HTTP 404');
  });
});

test('controller: source ids from the renderer are only ever looked up (no path traversal)', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl: async () => fakeResponse('x') });
    await controller.init();
    assert.equal(controller.getSourceById('../../etc/passwd'), null);
    await assert.rejects(() => controller.setSourceEnabled('../../etc/passwd', true), /unknown source/);
    assert.deepEqual(await controller.removeSource('../../etc/passwd'), { id: '../../etc/passwd', removed: false });
    // built-in ids cannot be removed either
    assert.deepEqual(await controller.removeSource('easylist'), { id: 'easylist', removed: false });
    assert.equal(store.getConfig().customSources.length, 0);
  });
});

// ---------------------------------------------------------------- custom rules syntax

function matches(engine, url, { sourceUrl = 'https://page.example.org/', resourceType = 'script' } = {}) {
  return matchRequest(engine, { url, sourceUrl, resourceType }).block;
}

test('custom rules: ABP syntax actually compiles and matches', () => {
  // 1) domain anchor
  const anchor = buildEngine('||ads.example.com^');
  assert.equal(matches(anchor, 'https://ads.example.com/x.js'), true);
  assert.equal(matches(anchor, 'https://example.com/x.js'), false);

  // 2) wildcard in the path
  const wildcard = buildEngine('||example.com/ads/*');
  assert.equal(matches(wildcard, 'https://example.com/ads/banner.png', { resourceType: 'image' }), true);
  assert.equal(matches(wildcard, 'https://example.com/logo.png', { resourceType: 'image' }), false);

  // 3) bare substring pattern
  const substring = buildEngine('example.com');
  assert.equal(matches(substring, 'https://cdn.example.net/example.com/a.js'), true);
  assert.equal(matches(substring, 'https://cdn.example.net/other.js'), false);

  // 4) @@ exception wins over a blocking rule
  const exception = buildEngine(['||example.com^', '@@||example.com^'].join('\n'));
  assert.equal(matches(exception, 'https://sub.example.com/a.js'), false);

  // 5) regex rule
  const regex = buildEngine('/banner\\d+/');
  assert.equal(matches(regex, 'https://cdn.example.net/banner123.gif', { resourceType: 'image' }), true);
  assert.equal(matches(regex, 'https://cdn.example.net/logo.gif', { resourceType: 'image' }), false);

  // 6) $third-party
  const thirdParty = buildEngine('||tracker.example.com^$third-party');
  assert.equal(matches(thirdParty, 'https://tracker.example.com/t.js', { sourceUrl: 'https://news.example.org/' }), true);
  assert.equal(matches(thirdParty, 'https://tracker.example.com/t.js', { sourceUrl: 'https://tracker.example.com/' }), false);

  // 7) resource type options
  const onlyScript = buildEngine('||assets.example.com^$script');
  assert.equal(matches(onlyScript, 'https://assets.example.com/a.js', { resourceType: 'script' }), true);
  assert.equal(matches(onlyScript, 'https://assets.example.com/a.png', { resourceType: 'image' }), false);
  const onlyImage = buildEngine('||assets.example.com^$image');
  assert.equal(matches(onlyImage, 'https://assets.example.com/a.png', { resourceType: 'image' }), true);
  assert.equal(matches(onlyImage, 'https://assets.example.com/a.js', { resourceType: 'script' }), false);

  // 8) $domain=
  const byDomain = buildEngine('||ads.example.net^$domain=foo.com');
  assert.equal(matches(byDomain, 'https://ads.example.net/a.js', { sourceUrl: 'https://foo.com/page' }), true);
  assert.equal(matches(byDomain, 'https://ads.example.net/a.js', { sourceUrl: 'https://bar.com/page' }), false);

  // 9) $important overrides an exception
  const important = buildEngine(['||ads.example.com^$important', '@@||ads.example.com^'].join('\n'));
  assert.equal(matches(important, 'https://ads.example.com/x.js'), true);
});

test('analyzeFilterText counts effective lines and skips cosmetics / unsupported syntax', () => {
  const text = [
    '! comment line',
    '||ads.example.com^',
    '||example.com/ads/*',
    '@@||allowed.example.com^',
    '/banner\\d+/',
    '||example.com^$third-party',
    'example.com##.ad-banner',
    '#@#.ad-banner',
    'example.com#?#div:has(.ad)',
    'example.com#$#body { overflow: auto }',
    'example.com#%#//scriptlet("x")',
    'example.com##+js(abort-on-property-read, ads)',
    'example.com$$script[tag-content="ads"]',
    'not a valid filter $nonsense-option',
    ''
  ].join('\n');
  const stats = analyzeFilterText(text);
  assert.equal(stats.lines, 13); // comment + blanks excluded
  assert.equal(stats.effective, 5);
  assert.equal(stats.skipped, 8);
  // classified by @ghostery/adblocker's own parser: 3 cosmetics + 5 unsupported/adguard-syntax
  assert.equal(stats.cosmetic, 3);
  assert.equal(stats.unsupported, 5);
  assert.equal(stats.effective + stats.cosmetic + stats.unsupported <= stats.lines, true);
  // garbage never throws
  assert.doesNotThrow(() => analyzeFilterText('###\n$$$\n[[[\n$domain=\n\u0000'));
  assert.deepEqual(analyzeFilterText('').effective, 0);
});

test('validateCustomRulesText enforces size and line limits', () => {
  assert.equal(validateCustomRulesText('||ads.example.com^').ok, true);
  assert.deepEqual(validateCustomRulesText(`||a.example.com^\n`.repeat(MAX_CUSTOM_RULES_LINES + 1)), {
    ok: false,
    error: 'too-many-lines'
  });
  const big = 'a'.repeat(MAX_CUSTOM_RULES_BYTES + 1);
  assert.deepEqual(validateCustomRulesText(big), { ok: false, error: 'too-large' });
  // loading path truncates instead of throwing
  assert.equal(normalizeCustomRulesText(big).length <= MAX_CUSTOM_RULES_BYTES, true);
  const manyLines = normalizeCustomRulesText('||a.example.com^\n'.repeat(MAX_CUSTOM_RULES_LINES + 500));
  assert.equal(manyLines.split('\n').length, MAX_CUSTOM_RULES_LINES);
  assert.equal(normalizeCustomRulesText('a\r\nb').split('\n').length, 2);
  assert.equal(normalizeCustomRulesText(undefined), '');
});

test('controller: custom rules are merged, applied, reported and can be turned off', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    store.saveConfig({
      sources: { ...defaultSourceState(), easylist: false, easyprivacy: false, 'peter-lowe': false }
    });
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl: async () => fakeResponse('x') });
    await controller.init();
    controller.setSupported(true);

    const rules = [
      '||ads.example.com^',
      '||example.com/ads/*',
      '@@||allowed.example.com^',
      '||tracker.example.com^$third-party',
      'example.com##.ad-banner',
      'example.com$$script[tag-content="x"]'
    ].join('\n');
    const stats = await controller.setCustomRules({ text: rules, enabled: true });
    assert.equal(stats.enabled, true);
    assert.equal(stats.effective, 4);
    assert.equal(stats.skipped, 2);
    assert.equal(controller.getStatus().customRules.effective, 4);
    assert.equal(controller.getStatus().engine.builtin, false);

    // combinedFiltersText() really contains the user's rules
    const combined = await controller.combinedFiltersText();
    assert.match(combined, /\|\|ads\.example\.com\^/);
    assert.match(combined, /@\|\|allowed\.example\.com\^/);

    assert.equal(matches(controller.engine, 'https://ads.example.com/a.js'), true);
    assert.equal(matches(controller.engine, 'https://allowed.example.com/a.js'), false);
    assert.equal(
      controller.handleRequest({ url: 'https://example.com/ads/banner.png', resourceType: 'image' }),
      'block'
    );

    // oversized rules are rejected with explicit codes and nothing is saved
    await assert.rejects(
      () => controller.setCustomRules({ text: 'a'.repeat(MAX_CUSTOM_RULES_BYTES + 1), enabled: true }),
      /too-large/
    );
    await assert.rejects(
      () => controller.setCustomRules({ text: '||a.example.com^\n'.repeat(MAX_CUSTOM_RULES_LINES + 1), enabled: true }),
      /too-many-lines/
    );
    assert.equal(store.getConfig().customRules, rules);

    // turning the feature off removes the user rules from the engine but keeps the text
    const off = await controller.setCustomRules({ text: rules, enabled: false });
    assert.equal(off.enabled, false);
    assert.equal(controller.getStatus().customRules.enabled, false);
    assert.equal(
      controller.handleRequest({ url: 'https://ads.example.com/a.js', resourceType: 'script' }),
      undefined
    );
    assert.equal((await controller.combinedFiltersText()).includes('||ads.example.com^'), false);
    assert.equal(store.getConfig().customRules, rules);
  });
});

test('controller: disabling custom rules leaves the other sources working', async () => {
  await withTempDir(async (dir) => {
    const store = new AdblockStore({ kv: makeKv() });
    store.load();
    const fetchImpl = async () => fakeResponse(SAMPLE_FILTERS, { status: 200 });
    const controller = new AdblockController({ store, dataDir: dir, fetchImpl });
    await controller.init();
    controller.setSupported(true);
    await controller.refresh({ force: true });
    await controller.setCustomRules({ text: '||only-custom.example.com^', enabled: true });
    assert.equal(matches(controller.engine, 'https://only-custom.example.com/a.js'), true);
    assert.equal(matches(controller.engine, 'https://doubleclick.net/ad.js'), true);

    await controller.setCustomRules({ text: '||only-custom.example.com^', enabled: false });
    assert.equal(matches(controller.engine, 'https://only-custom.example.com/a.js'), false);
    assert.equal(matches(controller.engine, 'https://doubleclick.net/ad.js'), true);
    assert.equal(controller.getStatus().engine.builtin, false);
  });
});

test('main entry: custom source / rules IPC channels are wired and map error codes', async () => {
  await withTempDir(async (dir) => {
    process.env.MIR_ADBLOCK_DATA_DIR = dir;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => fakeResponse('||ipc-custom.example.com^', { status: 200 });
    try {
      const mock = makeMockCtx(dir);
      await activate(mock.ctx);
      for (const channel of ['adblock:source:add', 'adblock:source:remove', 'adblock:rules:set']) {
        assert.equal(typeof mock.handlers.get(channel), 'function', channel);
      }

      const added = await mock.handlers.get('adblock:source:add')({ url: 'https://example.com/list.txt' });
      assert.equal(added.ok, true);
      assert.equal(added.data.added, true);
      assert.match(added.data.id, CUSTOM_SOURCE_ID_RE);
      assert.equal(added.data.state.sources.some((s) => s.id === added.data.id && s.custom && s.enabled), true);
      assert.equal(added.data.error, null);

      const bad = await mock.handlers.get('adblock:source:add')({ url: 'file:///etc/passwd' });
      assert.deepEqual(bad, { ok: false, error: 'invalid-url' });
      const dup = await mock.handlers.get('adblock:source:add')({ url: 'https://example.com/list.txt' });
      assert.deepEqual(dup, { ok: false, error: 'duplicate-url' });

      const rules = await mock.handlers.get('adblock:rules:set')({ text: '||ads.example.com^\nexample.com##.ad', enabled: true });
      assert.equal(rules.ok, true);
      assert.equal(rules.data.effective, 1);
      assert.equal(rules.data.skipped, 1);
      assert.equal(rules.data.state.customRules.effective, 1);
      assert.equal(rules.data.state.customRules.text.includes('||ads.example.com^'), true);
      const tooLarge = await mock.handlers.get('adblock:rules:set')({ text: 'a'.repeat(MAX_CUSTOM_RULES_BYTES + 1), enabled: true });
      assert.deepEqual(tooLarge, { ok: false, error: 'too-large' });

      const removed = await mock.handlers.get('adblock:source:remove')({ id: added.data.id });
      assert.equal(removed.ok, true);
      assert.equal(removed.data.removed, true);
      assert.equal(removed.data.state.sources.some((s) => s.id === added.data.id), false);

      mock.disposers.forEach((fn) => fn());
      await deactivate();
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.MIR_ADBLOCK_DATA_DIR;
    }
  });
});

test('i18n: new custom-source / custom-rules strings exist in both locales', () => {
  const keys = [
    'sourceAddPlaceholder',
    'sourceAdd',
    'sourceAdded',
    'sourceAddedFailed',
    'sourceRemoved',
    'invalidUrl',
    'duplicateUrl',
    'tooManySources',
    'customRulesSection',
    'customRulesPlaceholder',
    'customRulesEnable',
    'customRulesSave',
    'customRulesSaved',
    'customRulesHint',
    'customRulesStats',
    'customRulesDisabled',
    'rulesTooLarge',
    'rulesTooManyLines'
  ];
  setLocale('zh-CN');
  const zh = keys.map((key) => t(key));
  setLocale('en');
  const en = keys.map((key) => t(key));
  for (let i = 0; i < keys.length; i += 1) {
    assert.notEqual(zh[i], keys[i], `zh-CN missing key: ${keys[i]}`);
    assert.notEqual(en[i], keys[i], `en missing key: ${keys[i]}`);
    assert.equal(/[：（），。]/.test(en[i]), false, `full-width punctuation in en: ${keys[i]}`);
  }
  assert.match(t('customRulesStats', { effective: '3', skipped: '1' }), /3.*1/);
  setLocale(null);
});
