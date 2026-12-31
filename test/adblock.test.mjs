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
  pageUrlOf
} from '../src/shared/engine.js';
import { BUILTIN_RULES, BUILTIN_RULE_COUNT } from '../src/shared/builtin-rules.js';
import { RULE_SOURCES, defaultSourceState, normalizeSourceState } from '../src/shared/rules.js';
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
