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
  countRules
} from '../src/shared/engine.js';
import { BUILTIN_RULES, BUILTIN_RULE_COUNT } from '../src/shared/builtin-rules.js';
import { RULE_SOURCES, defaultSourceState, normalizeSourceState } from '../src/shared/rules.js';
import { AdblockController } from '../src/main/controller.js';
import { resolveAdblockDataDir } from '../src/shared/paths.js';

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
