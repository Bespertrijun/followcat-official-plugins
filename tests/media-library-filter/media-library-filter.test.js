// node --test tests/media-library-filter/media-library-filter.test.js
// media-library-filter：await 迁移（http.* 返回 Promise）、宿主 3s 超时之后才回来的结果（late）、
// hdr / dv 宿主真实形态、纯内存按季 LRU 缓存（cache_max_mb）、短负缓存 TTL、零 DB 热路径、
// 配置实时+定时兜底刷新、tmdbID→seriesID 缓存自愈、in-flight 并发复用、旧版库缓存迁移清理。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load, embyLib, flowCfg, payload, resp } = require('./harness');

const SDR = { height: 1080, codec: 'hevc', range: 'SDR' };
const HDR10 = { height: 1080, codec: 'hevc', range: 'HDR10' };
const DOVI = { height: 1080, codec: 'hevc', range: 'DOVI' };
const HOUR = 3600;

function outcomeCounters(c) {
  return Object.keys(c).filter((k) => /^(vetoed|allowed_|dry_run_would_veto|dry_run_would_partial|batch_partial_filtered)/.test(k) && c[k] > 0);
}

function matchingBatch(start, end) {
  const out = {};
  for (let ep = start; ep <= end; ep++) out[ep] = [SDR];
  return out;
}

function assertBitmapRange(base64, first, last, max) {
  const bytes = Buffer.from(base64, 'base64');
  for (let ep = 1; ep <= max; ep++) {
    const have = (bytes[(ep - 1) >> 3] & (1 << ((ep - 1) & 7))) !== 0;
    assert.equal(have, ep >= first && ep <= last, 'bitmap episode ' + ep);
  }
}

// 多季多剧 Emby mock：shows = { <tmdbID>: { id?: 's1', seasons: { <season>: { <ep>: [copy...] } } } }
function multiEmbyLib(shows, opts) {
  opts = opts || {};
  return function (url) {
    if (opts.onRequest) opts.onRequest(url);
    if (url.indexOf('IncludeItemTypes=Series') >= 0) {
      const m = url.match(/AnyProviderIdEquals=tmdb\.([^&]+)/);
      const tid = m ? decodeURIComponent(m[1]) : '';
      const show = shows[tid];
      if (!show) return resp({ Items: [] });
      return resp({ Items: [{ Id: show.id || ('s-' + tid), ProviderIds: { Tmdb: tid } }] });
    }
    if (url.indexOf('IncludeItemTypes=Episode') >= 0) {
      const m = url.match(/ParentId=([^&]+)/);
      const pid = m ? decodeURIComponent(m[1]) : '';
      let matchedShow = null;
      for (const tid of Object.keys(shows)) {
        const show = shows[tid];
        if ((show.id || ('s-' + tid)) === pid) { matchedShow = show; break; }
      }
      if (!matchedShow) return opts.emptyOnMissingParent ? resp({ Items: [] }) : resp('', 404);
      const sm = url.match(/ParentIndexNumber=([^&]+)/);
      const filterSeason = sm ? Number(decodeURIComponent(sm[1])) : null;
      const items = [];
      for (const sNum of Object.keys(matchedShow.seasons || {})) {
        if (filterSeason !== null && Number(sNum) !== filterSeason) continue;
        const eps = matchedShow.seasons[sNum] || {};
        for (const epNum of Object.keys(eps)) {
          items.push({
            ParentIndexNumber: Number(sNum),
            IndexNumber: Number(epNum),
            MediaSources: eps[epNum].map((c) => ({
              Container: c.container || 'mkv',
              MediaStreams: [
                { Type: 'Video', Height: c.height, Width: 1920, Codec: c.codec, BitDepth: c.bitDepth || 10, VideoRange: c.range },
                { Type: 'Audio', Codec: 'aac' },
              ],
            })),
          });
        }
      }
      return resp({ Items: items });
    }
    return resp('', 404);
  };
}

// 多季多剧 Plex mock：shows = { <tmdbID>: { key?: 'pk-1', seasons: { <season>: { <ep>: [copy...] } } } }
function multiPlexLib(shows, opts) {
  opts = opts || {};
  return function (url) {
    if (opts.onRequest) opts.onRequest(url);
    if (url.indexOf('/library/all') >= 0) {
      const metas = Object.keys(shows).map((tid) => ({
        ratingKey: shows[tid].key || ('pk-' + tid),
        Guid: [{ id: 'tmdb://' + tid }],
      }));
      return resp({ MediaContainer: { Metadata: metas } });
    }
    const m = url.match(/\/library\/metadata\/([^/]+)\/allLeaves/);
    if (m) {
      const key = decodeURIComponent(m[1]);
      let matchedShow = null;
      for (const tid of Object.keys(shows)) {
        const show = shows[tid];
        if ((show.key || ('pk-' + tid)) === key) { matchedShow = show; break; }
      }
      if (!matchedShow) return resp('', 404);
      const metas = [];
      for (const sNum of Object.keys(matchedShow.seasons || {})) {
        const eps = matchedShow.seasons[sNum] || {};
        for (const epNum of Object.keys(eps)) {
          metas.push({
            parentIndex: Number(sNum),
            index: Number(epNum),
            Media: eps[epNum].map((c) => ({
              videoResolution: c.height >= 2160 ? '4k' : String(c.height || 1080),
              videoCodec: c.codec || 'hevc',
              audioCodec: 'aac',
              container: c.container || 'mkv',
              videoProfile: c.range === 'HDR10' ? 'main 10 hdr' : 'main 10',
              colorTrc: c.range === 'HDR10' ? 'hdr10' : '',
              Part: [{
                Stream: [
                  { streamType: 1, bitDepth: c.bitDepth || 10, DOVIPresent: c.range === 'DOVI' ? 1 : 0 },
                  { streamType: 2, codec: 'aac' },
                ],
              }],
            })),
          });
        }
      }
      return resp({ MediaContainer: { Metadata: metas } });
    }
    return resp('', 404);
  };
}

// ─── await 迁移与基础行为 ──────────────────────────────────────────────────────

test('should_download 回调是 async：http 返回 Promise，同规格副本 → resolve false，vetoed 计数', async () => {
  const p = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: embyLib([SDR]) });
  const r = p.hooks.should_download(payload());
  assert.equal(typeof r.then, 'function', 'handler must return a Promise');
  assert.equal(await r, false);
  assert.equal(p.counters().vetoed, 1);
  assert.equal(p.counters().late, 0);
  assert.ok(p.logs.some((l) => /should_download flow=f1 .*decision=veto/.test(l[1])));
});

test('库里没有这一集 → 放行（allowed_not_in_lib）并进内存缓存；http 故障（reject）→ fail-open 放行、不写缓存', async () => {
  const miss = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: embyLib({ 9: [SDR] }) });
  assert.equal(await miss.hooks.should_download(payload()), true);
  assert.equal(miss.counters().allowed_not_in_lib, 1);
  assert.equal(miss.cacheStats().entries, 1, 'a clean miss is cached in memory');
  assert.deepEqual(miss.cacheKeys(), [], 'cache stays purely in memory (never written to DB)');

  // 8（operator）：请求失败不是「库里没有」——计 allowed_error、不计 allowed_not_in_lib、不写缓存
  const down = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: () => { throw new Error('http GET x: connection refused'); } });
  assert.equal(await down.hooks.should_download(payload()), true);
  assert.equal(down.counters().allowed_error, 1);
  assert.equal(down.counters().allowed_not_in_lib, 0);
  assert.equal(down.counters().vetoed, 0);
  assert.equal(down.cacheStats().entries, 0);
  assert.match(down.stats().errors.emby_last_error, /connection refused/);
  await down.runTimers();
  assert.match(down.cfg.emby_last_error, /connection refused/);
  assert.ok(down.logs.some((l) => /reason=lib_error/.test(l[1])), 'decision log names the failure');
});

test('合集：部分集在库 → resolve { have_bitmap }（await 之后照样拿到结构化返回）', async () => {
  const p = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: embyLib({ 9: [SDR] }) });
  const r = await p.hooks.should_download(payload({ media: { episode: 9, episode_end: 10 } }));
  assert.deepEqual(JSON.parse(JSON.stringify(r)), { have_bitmap: 'AAE=' });
  assert.equal(p.counters().batch_partial_filtered, 1);
});

// ─── 超时之后才回来的结果（G4） ────────────────────────────────────────────────

function slowLib(p, lib, delayMs) {
  return (url) => {
    if (url.indexOf('Episode') >= 0) p.advance(delayMs); // 这枪在途期间墙钟走过 delayMs
    return lib(url);
  };
}

test('单集：结果在宿主 3s 超时之后才回来 → 返回真实裁决（不自毁否决）、计 late、打一条不带裁决的 warn、不记决策日志、不动其它计数、内存缓存照写', async () => {
  let p;
  p = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: (url) => slowLib(p, embyLib([SDR]), 3100)(url) });
  // 真实裁决为 false：宿主已超时会忽略，若宿主因调度抖动仍在等则能救回否决
  assert.equal(await p.hooks.should_download(payload()), false);
  const c = p.counters();
  assert.equal(c.late, 1);
  assert.deepEqual(outcomeCounters(c), []);
  assert.equal(c.should_download_seen, 1);
  assert.ok(!p.logs.some((l) => /should_download flow=/.test(l[1])), 'no decision log line');
  const warns = p.logs.filter((l) => l[0] === 'warn');
  assert.equal(warns.length, 1);
  assert.match(warns[0][1], /after the host's 3000ms timeout/);
  assert.match(warns[0][1], /flow=f1 tmdb=1429 s1e8/);
  assert.ok(!/decision|veto|allow=/.test(warns[0][1].replace('host may have already allowed the download', '')), 'warn must not carry a verdict: ' + warns[0][1]);
  assert.equal(p.cacheStats().entries, 1, 'late result still fills the memory cache');

  // 后续同集直接命中刚写进来的内存缓存，0 HTTP
  const httpAfter = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.httpCalls.length, httpAfter);
});

test('合集：批量拉取在 3s 之后才回来 → 返回真实裁决（全命中 false / 部分命中 bitmap / dry_run 恒 true）、计 late、warn 带集号区间', async () => {
  // 全命中：返回 false，不计 vetoed
  let p;
  p = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: (url) => slowLib(p, embyLib({ 9: [SDR], 10: [SDR] }), 3500)(url) });
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9, episode_end: 10 } })), false);
  const c = p.counters();
  assert.equal(c.late, 1);
  assert.equal(c.vetoed, 0);
  const warns = p.logs.filter((l) => l[0] === 'warn');
  assert.equal(warns.length, 1);
  assert.match(warns[0][1], /s1e9-10/);
  assert.equal(p.cacheStats().entries, 1, 'late batch result still warms the season cache');

  // 部分命中：返回 { have_bitmap }，不计 batch_partial_filtered
  let pPartial;
  pPartial = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: (url) => slowLib(pPartial, embyLib({ 9: [SDR] }), 3500)(url) });
  const rPartial = await pPartial.hooks.should_download(payload({ media: { episode: 9, episode_end: 10 } }));
  assert.deepEqual(JSON.parse(JSON.stringify(rPartial)), { have_bitmap: 'AAE=' });
  assert.equal(pPartial.counters().late, 1);
  assert.equal(pPartial.counters().batch_partial_filtered, 0);

  // dry_run=1 时即便 late 也恒返回 true（且不计 dry_run_would_*）
  let pDry;
  pDry = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { dry_run: '1' }),
    httpGet: (url) => slowLib(pDry, embyLib({ 9: [SDR], 10: [SDR] }), 3500)(url),
  });
  assert.equal(await pDry.hooks.should_download(payload({ media: { episode: 9, episode_end: 10 } })), true);
  assert.equal(await pDry.hooks.should_download(payload({ media: { episode: 9 } })), true);
  assert.equal(pDry.counters().late, 1);
  assert.equal(pDry.counters().dry_run_would_veto, 1); // 第二次命中缓存不 late
});

test('按时回来（2.9s）不算 late', async () => {
  let p;
  p = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: (url) => slowLib(p, embyLib([SDR]), 2900)(url) });
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.counters().late, 0);
  assert.equal(p.counters().vetoed, 1);
});

test('2B：第一步（series 查询）耗 2600ms 不再步间截断——第二步若 3s 内完成直接否决，超 3s 则按 late 预热缓存供下次 0 HTTP 命中', async () => {
  // 场景 A：Step 1 = 2600ms，Step 2 = 200ms，合计 2800ms < 3000ms → 直接否决并预热缓存
  let p1;
  const lib1 = embyLib([SDR]);
  p1 = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('Series') >= 0) p1.advance(2600);
      if (url.indexOf('Episode') >= 0) p1.advance(200);
      return lib1(url);
    },
  });
  assert.equal(await p1.hooks.should_download(payload()), false);
  assert.equal(p1.httpCalls.length, 2, 'Step 2 still fires after slow Step 1');
  assert.equal(p1.counters().vetoed, 1);
  assert.equal(p1.counters().late, 0);
  assert.equal(p1.cacheStats().entries, 1);
  assert.equal(p1.cacheStats().series_id_entries, 1);

  // 场景 B：Step 1 = 2600ms，Step 2 = 600ms，合计 3200ms > 3000ms → 计 late，但整剧与 seriesID 均已预热，下次 0 HTTP 否决
  let p2;
  const lib2 = embyLib([SDR]);
  p2 = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('Series') >= 0) p2.advance(2600);
      if (url.indexOf('Episode') >= 0) p2.advance(600);
      return lib2(url);
    },
  });
  assert.equal(await p2.hooks.should_download(payload()), false);
  assert.equal(p2.httpCalls.length, 2);
  assert.equal(p2.counters().late, 1);
  assert.equal(p2.counters().vetoed, 0);
  assert.equal(p2.counters().allowed_error, 0);
  assert.equal(p2.cacheStats().entries, 1);
  assert.equal(p2.cacheStats().series_id_entries, 1);
  const afterWarm = p2.httpCalls.length;
  assert.equal(await p2.hooks.should_download(payload()), false);
  assert.equal(p2.httpCalls.length, afterWarm, 'next request hits warmed cache with 0 HTTP');
});

test('软预算挡不住在途请求：已发出的那一枪自己拖过 3s → 按 late 记账但仍返回真实裁决', async () => {
  let p;
  const lib = embyLib([SDR]);
  p = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: (url) => { if (url.indexOf('Episode') >= 0) p.advance(9000); return lib(url); } });
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.httpCalls.length, 2);
  assert.equal(p.counters().late, 1);
  assert.equal(p.counters().vetoed, 0);
});

test('G4：合集批量拉取失败、但失败时已过宿主 3s → 按 late 处理（不计 allowed_error）', async () => {
  let p;
  p = load({ config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => { if (url.indexOf('Episode') >= 0) { p.advance(3500); throw new Error('http GET x: context deadline exceeded'); } return embyLib({ 9: [SDR] })(url); } });
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9, episode_end: 10 } })), true);
  const c = p.counters();
  assert.equal(c.late, 1);
  assert.equal(c.allowed_error, 0);
  assert.deepEqual(outcomeCounters(c), []);
  assert.equal(p.logs.filter((l) => l[0] === 'warn').length, 1);
  assert.ok(!p.logs.some((l) => /should_download \[batch\]/.test(l[1])), 'no decision log line');
});

test('G4：单集查库外层 catch 抛异常在 3s 之内 → allowed_error + error 日志；超 3s → late、不计 allowed_error、不打 error', async () => {
  // 在 embyGet 成功返回后，让下一次 nowSec/nowMs 抛异常一次，真正命中 decideShouldDownload 的 catch 分支
  const runCase = async (advanceMs) => {
    let p;
    let armThrow = false;
    p = load({
      config: flowCfg({ resolution: { op: '==' } }),
      httpGet: (url) => {
        if (url.indexOf('Episode') >= 0) {
          if (advanceMs) p.advance(advanceMs);
          armThrow = true;
        }
        return embyLib({ 9: [SDR] })(url);
      },
    });
    const origNow = p.ctx.__nowMs;
    p.ctx.__nowMs = () => {
      if (armThrow) { armThrow = false; throw new Error('outer-lib-boom'); }
      return origNow();
    };
    const r = await p.hooks.should_download(payload());
    return { p, r };
  };

  // < 3s：计 allowed_error 并打 error 日志
  const fast = await runCase(0);
  assert.equal(fast.r, true);
  assert.equal(fast.p.counters().allowed_error, 1);
  assert.equal(fast.p.counters().late, 0);
  assert.ok(fast.p.logs.some((l) => l[0] === 'error' && /outer-lib-boom/.test(l[1])), 'fast exception logs error');

  // > 3s：按 late 处理、不计 allowed_error、不打 error 日志
  const late = await runCase(3500);
  assert.equal(late.r, true);
  assert.equal(late.p.counters().late, 1);
  assert.equal(late.p.counters().allowed_error, 0);
  assert.ok(!late.p.logs.some((l) => l[0] === 'error'), 'no error log for a late exception');
});

test('G4：合集查库外层 catch 抛异常在 3s 之内 → allowed_error + error 日志；超 3s → late', async () => {
  const runBatchCase = async (advanceMs) => {
    let p;
    let armThrow = false;
    p = load({
      config: flowCfg({ resolution: { op: '==' } }),
      httpGet: (url) => {
        if (url.indexOf('Episode') >= 0) {
          if (advanceMs) p.advance(advanceMs);
          armThrow = true;
        }
        return embyLib({ 9: [SDR] })(url);
      },
    });
    const origNow = p.ctx.__nowMs;
    p.ctx.__nowMs = () => {
      if (armThrow) { armThrow = false; throw new Error('outer-batch-boom'); }
      return origNow();
    };
    const r = await p.hooks.should_download(payload({ media: { episode: 9, episode_end: 10 } }));
    return { p, r };
  };

  const fast = await runBatchCase(0);
  assert.equal(fast.r, true);
  assert.equal(fast.p.counters().allowed_error, 1);
  assert.equal(fast.p.counters().late, 0);
  assert.ok(fast.p.logs.some((l) => l[0] === 'error' && /outer-batch-boom/.test(l[1])));

  const late = await runBatchCase(3500);
  assert.equal(late.r, true);
  assert.equal(late.p.counters().late, 1);
  assert.equal(late.p.counters().allowed_error, 0);
  assert.ok(!late.p.logs.some((l) => l[0] === 'error'));
});

test('G4：handler 判定阶段抛异常且已过 3s → 兜底按 late 处理，warn 带 error=', async () => {
  let p;
  p = load({ config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => { if (url.indexOf('Episode') >= 0) p.advance(3500); return embyLib([SDR])(url); } });
  const badPayload = payload();
  Object.defineProperty(badPayload.tags, 'resolution', {
    get() { p.advance(3500); throw new Error('boom-late'); },
    enumerable: true,
  });
  assert.equal(await p.hooks.should_download(badPayload), true);
  const c = p.counters();
  assert.equal(c.late, 1);
  assert.equal(c.allowed_error, 0);
  const warns = p.logs.filter((l) => l[0] === 'warn');
  assert.equal(warns.length, 1);
  assert.match(warns[0][1], /error=Error: boom-late/);
  assert.ok(!p.logs.some((l) => l[0] === 'error'));
});

// ─── 0.4.2 零 DB 热路径 + 纯内存按季缓存 + 计数器延迟落盘 ───────────────────────

test('热路径 0 DB 读写：单集、200 集合集、flow_disabled 期间不触发任何 config.get/set/list/delete', async () => {
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: embyLib(matchingBatch(1, 200)),
  });
  const getsBefore = p.configGets.length;
  const setsBefore = p.configSets.length;
  const listsBefore = p.configListCalls();
  const deletesBefore = p.deletes.length;

  assert.equal(await p.hooks.should_download(payload({ flow_id: 'disabled_flow' })), true);
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 200 } })), false);
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 200 } })), false);
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 150 } })), false);

  assert.equal(p.configGets.length, getsBefore, '0 config.get during should_download');
  assert.equal(p.configSets.length, setsBefore, '0 config.set during should_download');
  assert.equal(p.configListCalls(), listsBefore, '0 config.list during should_download');
  assert.equal(p.deletes.length, deletesBefore, '0 config.delete during should_download');
  assert.equal(p.httpCalls.length, 2, 'batch + cached batch + single ep share 1 Emby fetch');
  assert.deepEqual(p.cacheKeys(), [], 'no lib_cache_* persisted to DB');
  assert.equal(p.cacheStats().entries, 1, 'entire 200-ep season stored as 1 memory entry');

  // 统计数字已在内存里实时累加，跑定时器后分步落盘
  assert.equal(p.counters().should_download_seen, 4);
  assert.equal(p.counters().vetoed, 3);
  await p.runTimers();
  assert.equal(p.cfg.should_download_seen, '4');
  assert.equal(p.cfg.vetoed, '3');
  assert.deepEqual(p.cacheKeys(), [], 'timer flush writes stats only, never lib_cache_*');
});

test('100 集部分命中返回精确 have_bitmap，Emby 按季查询互不覆盖且跨季复用 seriesID 缓存', async () => {
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: multiEmbyLib({
      1429: {
        seasons: {
          0: matchingBatch(1, 2),
          1: matchingBatch(1, 50),
          2: matchingBatch(1, 12),
        },
      },
    }),
  });

  // 单集触发查 S1：默认带 ParentIndexNumber=1，仅缓存 S1 + seriesID
  assert.equal(await p.hooks.should_download(payload({ media: { season: 1, episode: 5 } })), false);
  assert.equal(p.httpCalls.length, 2);
  assert.ok(p.httpCalls[1].indexOf('ParentIndexNumber=1') >= 0, 'Emby default query filters by ParentIndexNumber=1');
  assert.equal(p.cacheStats().entries, 1, 'only S1 cached from S1 fetch');
  assert.equal(p.cacheStats().series_id_entries, 1);

  // S1 合集 1-100（1-50 命中、51-100 缺集，60s 短负缓存窗口内）→ 0 HTTP 直接出精确 bitmap
  const res = await p.hooks.should_download(payload({ media: { season: 1, episode: 1, episode_end: 100 } }));
  assertBitmapRange(res.have_bitmap, 1, 50, 100);
  assert.equal(p.httpCalls.length, 2, 'S1 batch reuses S1 season cache');

  // S2 复用已缓存 seriesID（只发 1 次 ParentIndexNumber=2 HTTP，不查 Series，也不抹掉 S1 缓存）
  assert.equal(await p.hooks.should_download(payload({ media: { season: 2, episode: 1, episode_end: 12 } })), false);
  assert.equal(p.httpCalls.length, 3, 'S2 reuses cached seriesID with 1 per-season Episode HTTP');
  assert.ok(p.httpCalls[2].indexOf('ParentIndexNumber=2') >= 0);
  assert.equal(p.cacheStats().entries, 2, 'both S1 and S2 cached independently');

  // S0（特别篇）同样按 ParentIndexNumber=0 精确查询并复用 seriesID
  assert.equal(await p.hooks.should_download(payload({ media: { season: 0, episode: 1 } })), false);
  assert.equal(p.httpCalls.length, 4);
  assert.ok(p.httpCalls[3].indexOf('ParentIndexNumber=0') >= 0, 'S0 specials query passes ParentIndexNumber=0');
  assert.equal(p.cacheStats().entries, 3);
});

// ─── 正/负缓存分级 TTL（命中 3600s，缺集/不匹配 60s） ───────────────────────────

test('分级 TTL：正命中沿用 3600s；缺集 60s 内复用缓存、超过 60s 自动重查感知新入库集', async () => {
  const showState = { 1429: { seasons: { 1: { 1: [SDR], 2: [SDR] } } } };
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: multiEmbyLib(showState),
  });

  // t=0: 合集 E1-3 → 缺 E3，返回 have_bitmap (1,2)
  const r1 = await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 3 } }));
  assertBitmapRange(r1.have_bitmap, 1, 2, 3);
  assert.equal(p.httpCalls.length, 2);

  // t=30s（< 60s）: 同合集 E1-3 与单集 E3 走短负缓存，不打 Emby
  p.advance(30 * 1000);
  const r2 = await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 3 } }));
  assertBitmapRange(r2.have_bitmap, 1, 2, 3);
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 3 } })), true);
  assert.equal(p.httpCalls.length, 2, 'missing episodes stay cached within 60s negative TTL');

  // t=120s（> 60s, < 3600s）:
  // 1) 已存在的 E1 依然走正命中缓存（0 HTTP）
  p.advance(90 * 1000);
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1 } })), false);
  assert.equal(p.httpCalls.length, 2, 'positive hit stays cached for full cache_ttl_sec');

  // 2) 现在 Emby 入库了 E3：再查 E1-3 时超过 60s 短负缓存 → 自动刷新 Emby（且复用 seriesID，只发 1 次 HTTP！）→ 整包否决
  showState[1429].seasons[1][3] = [SDR];
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 3 } })), false);
  assert.equal(p.httpCalls.length, 3, 'refreshed via cached seriesID (only 1 Episode HTTP call)');
  assert.equal(p.httpCalls[2].indexOf('IncludeItemTypes=Episode') >= 0, true);
});

test('分级 TTL：规格不匹配（库里 SDR 遇 HDR 种子）超过 60s 后刷新，能感知 Emby 洗版成 HDR', async () => {
  const showState = { 1429: { seasons: { 1: { 8: [SDR] } } } };
  const p = load({
    config: flowCfg({ resolution: { op: '==' }, hdr: { op: '==' } }),
    httpGet: multiEmbyLib(showState),
  });
  assert.equal(await p.hooks.should_download(payload({ tags: { hdr: 'HDR' } })), true);
  assert.equal(p.httpCalls.length, 2);

  // 30s 内不重查
  p.advance(30 * 1000);
  assert.equal(await p.hooks.should_download(payload({ tags: { hdr: 'HDR' } })), true);
  assert.equal(p.httpCalls.length, 2);

  // 超过 60s 且 Emby 已升级 HDR10 → 刷新后立即否决
  p.advance(40 * 1000);
  showState[1429].seasons[1][8] = [HDR10];
  assert.equal(await p.hooks.should_download(payload({ tags: { hdr: 'HDR' } })), false);
  assert.equal(p.httpCalls.length, 3);
});

// ─── cache_max_mb 按字节 LRU 淘汰、关闭缓存与 /clear-cache ──────────────────────

test('cache_max_mb 字节上限按 LRU 淘汰：访问过的旧季保活，最久未访问的季被踢出', async () => {
  const shows = {
    1001: { seasons: { 1: matchingBatch(1, 20) } },
    1002: { seasons: { 1: matchingBatch(1, 20) } },
    1003: { seasons: { 1: matchingBatch(1, 20) } },
  };
  // 先测单季大约占多少字节，把上限设到刚好能装下 2 季但装不下 3 季
  const probe = load({ config: flowCfg({ resolution: { op: '==' } }), httpGet: multiEmbyLib(shows) });
  await probe.hooks.should_download(payload({ media: { tmdb_id: '1001', episode: 1 } }));
  const oneSeasonBytes = probe.cacheStats().bytes;
  assert.ok(oneSeasonBytes > 1000);
  const limitMb = String((oneSeasonBytes * 2.5) / (1024 * 1024));

  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { cache_max_mb: limitMb }),
    httpGet: multiEmbyLib(shows),
  });

  // 依次缓存 1001、1002
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '1001', episode: 1 } })), false);
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '1002', episode: 1 } })), false);
  assert.equal(p.cacheStats().entries, 2);

  // 再次访问 1001，刷新其 LRU 顺序（现在 1002 变成最久未访问）
  const callsBeforeTouch = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '1001', episode: 2 } })), false);
  assert.equal(p.httpCalls.length, callsBeforeTouch);

  // 写入 1003 → 触发 LRU 淘汰，应踢掉 1002、保留 1001 和 1003
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '1003', episode: 1 } })), false);
  assert.equal(p.cacheStats().entries, 2);
  assert.ok(p.cacheStats().bytes <= p.cacheStats().max_bytes);

  const callsAfterEvict = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '1001', episode: 3 } })), false);
  assert.equal(p.httpCalls.length, callsAfterEvict, '1001 stayed in LRU cache');

  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '1002', episode: 1 } })), false);
  assert.ok(p.httpCalls.length > callsAfterEvict, '1002 was evicted and had to re-fetch');
});

test('cache_max_mb=0 或 cache_ttl_sec=0 关闭缓存；/clear-cache 仅接受 POST；cache_max_mb 硬上限 256MB', async () => {
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: embyLib([SDR]),
  });
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.cacheStats().entries, 1);
  assert.equal(p.cacheStats().series_id_entries, 1);

  // GET /clear-cache 被拒绝且不清空缓存
  const getRes = await p.apis['/clear-cache']({ method: 'GET', body: '', query: {} });
  assert.equal(getRes.ok, false);
  assert.equal(p.cacheStats().entries, 1);
  assert.equal(p.cacheStats().series_id_entries, 1);

  const cleared = await p.apis['/clear-cache']({ method: 'POST', body: '', query: {} });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared_entries, 1);
  assert.equal(cleared.cleared_series_ids, 1);
  assert.equal(p.cacheStats().entries, 0);
  assert.equal(p.cacheStats().series_id_entries, 0);

  // 设 cache_max_mb=0 后不再缓存
  const saveRes = await p.apis['/save-config']({ method: 'POST', body: JSON.stringify({ cache_max_mb: '0' }), query: {} });
  assert.equal(saveRes.ok, true);
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.cacheStats().entries, 0);
  const calls1 = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.httpCalls.length, calls1 + 2, 'cache_max_mb=0 disables both season and seriesID cache');

  // 非法或超 256MB 上限的 cache_max_mb 被 /save-config 拒绝；256 允许
  assert.equal((await p.apis['/save-config']({ method: 'POST', body: JSON.stringify({ cache_max_mb: '-5' }), query: {} })).ok, false);
  assert.equal((await p.apis['/save-config']({ method: 'POST', body: JSON.stringify({ cache_max_mb: '257' }), query: {} })).ok, false);
  assert.equal((await p.apis['/save-config']({ method: 'POST', body: JSON.stringify({ cache_max_mb: '16' }), query: {} })).ok, true);
  assert.equal(p.stats().config.cache_max_mb, 16);
  assert.equal((await p.apis['/save-config']({ method: 'POST', body: JSON.stringify({ cache_max_mb: '256' }), query: {} })).ok, true);
  assert.equal(p.stats().config.cache_max_mb, 256);

  // 绕开 UI/API 直接改库写超大值时，配置重载后运行时兜底 clamp 到 256MB
  assert.equal((await p.apis['/save-config']({ method: 'POST', body: JSON.stringify({ cache_max_mb: '16' }), query: {} })).ok, true);
  p.cfg.cache_max_mb = '99999';
  await p.apis['/flows']({ method: 'GET', body: '', query: {} });
  assert.equal(p.stats().config.cache_max_mb, 256);
  assert.equal(p.cacheStats().max_bytes, 256 * 1024 * 1024);
});

test('关闭缓存（cache_ttl_sec=0）时不打断其它剧的 in-flight 并发复用', async () => {
  const lib = multiEmbyLib({
    A: { id: 'sA', seasons: { 1: { 8: [SDR] } } },
    B: { id: 'sB', seasons: { 1: { 8: [SDR] } } },
  });
  let releaseB = [];
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { cache_ttl_sec: '0' }),
    httpGet: (url) => {
      if (url.indexOf('ParentId=sB') >= 0) {
        return new Promise((resolve) => { releaseB.push(() => resolve(lib(url))); });
      }
      return lib(url);
    },
  });

  const b1 = p.hooks.should_download(payload({ media: { tmdb_id: 'B' } }));
  for (let i = 0; i < 20 && !releaseB.length; i++) await Promise.resolve();
  assert.equal(releaseB.length, 1);

  // 剧 A 完成后走 putMemCache（ttl=0），不能清空 inFlight
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: 'A' } })), false);
  const before = p.httpCalls.length;
  const b2 = p.hooks.should_download(payload({ media: { tmdb_id: 'B' } }));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(p.httpCalls.length - before, 0, 'concurrent same-show call must still reuse in-flight when cache is disabled');

  releaseB.forEach((f) => f());
  assert.deepEqual(await Promise.all([b1, b2]), [false, false]);
});

// ─── tmdbID → seriesID 缓存与 404 自愈 ──────────────────────────────────────────

test('seriesID 缓存失效返回 404 时自动清掉并重查 Series 拿到新 ID 写回缓存', async () => {
  let activeSeriesId = 'old-id';
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { cache_ttl_sec: '3600' }),
    httpGet: (url) => {
      if (url.indexOf('IncludeItemTypes=Series') >= 0) {
        return resp({ Items: [{ Id: activeSeriesId, ProviderIds: { Tmdb: '1429' } }] });
      }
      if (url.indexOf('ParentId=' + activeSeriesId) >= 0) {
        return resp({
          Items: [{
            ParentIndexNumber: 1,
            IndexNumber: 8,
            MediaSources: [{ Container: 'mkv', MediaStreams: [{ Type: 'Video', Height: 1080, Width: 1920, Codec: 'hevc', BitDepth: 10, VideoRange: 'SDR' }, { Type: 'Audio', Codec: 'aac' }] }],
          }],
        });
      }
      return resp('', 404);
    },
  });

  // 首次查：拿 old-id 并缓存
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
  assert.equal(p.httpCalls.length, 2);

  // 超过 60s 短负缓存且 Emby 重建了条目（id 变成 new-id）
  p.advance(70 * 1000);
  activeSeriesId = 'new-id';
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 8 } })), false);
  // 第 1 次用缓存命中 ep8（正命中！）；改查缺失的 ep9 触发刷新：
  // 1) ParentId=old-id → 404
  // 2) 重查 Series → new-id
  // 3) ParentId=new-id → 200
  const callsBeforeRefresh = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
  assert.equal(p.httpCalls.length - callsBeforeRefresh, 3, '404 on stale seriesID triggers 1 fresh Series + 1 Episode retry');

  // 再过 70s 刷新 ep9：此时已缓存 new-id，直接 1 次 Episode HTTP 成功
  p.advance(70 * 1000);
  const callsAfterHeal = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
  assert.equal(p.httpCalls.length - callsAfterHeal, 1, 'healed new seriesID is cached for subsequent refreshes');
});

test('Emby seriesID 缓存失效返回 200+空列表 时自动清掉并重查拿到新 ID', async () => {
  let activeId = 'old';
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('IncludeItemTypes=Series') >= 0) {
        return resp({ Items: [{ Id: activeId, ProviderIds: { Tmdb: '1429' } }] });
      }
      if (url.indexOf('ParentId=' + activeId) >= 0) {
        return resp({
          Items: [{
            ParentIndexNumber: 1,
            IndexNumber: 8,
            MediaSources: [{ Container: 'mkv', MediaStreams: [{ Type: 'Video', Height: 1080, Width: 1920, Codec: 'hevc', BitDepth: 10, VideoRange: 'SDR' }] }],
          }],
        });
      }
      return resp({ Items: [] }); // 200 + empty for stale ParentId
    },
  });

  // 首次查 ep9 缓存 old-id；随后 Emby 重建该剧为 new
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
  activeId = 'new';

  for (let i = 0; i < 5; i++) {
    p.advance(10 * 60 * 1000);
    assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
    assert.equal(await p.hooks.should_download(payload({ media: { episode: 8 } })), false, 'S1E8 must be vetoed after 200+empty self-heal');
  }
});

test('Plex showKey 缓存复用 + 404 与 200空列表 自愈；空剧壳(0集)不缓存 ID', async () => {
  let activeKey = 'pk-old';
  let staleStatus = 404;
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { emby_enabled: '0' }, PLEX_CFG),
    httpGet: (url) => {
      if (url.indexOf('/library/all') >= 0) {
        return resp({
          MediaContainer: {
            Metadata: [
              { ratingKey: activeKey, Guid: [{ id: 'tmdb://1429' }] },
              { ratingKey: 'pk-empty', Guid: [{ id: 'tmdb://8888' }] },
            ],
          },
        });
      }
      if (url.indexOf('/library/metadata/' + activeKey + '/allLeaves') >= 0) {
        return resp({
          MediaContainer: {
            Metadata: [{ parentIndex: 1, index: 8, Media: [{ videoResolution: '1080', videoCodec: 'hevc', container: 'mkv' }] }],
          },
        });
      }
      if (url.indexOf('/library/metadata/pk-empty/allLeaves') >= 0) {
        return resp({ MediaContainer: { Metadata: [] } });
      }
      return staleStatus === 404 ? resp('', 404) : resp({ MediaContainer: { Metadata: [] } });
    },
  });

  // 0 集空剧壳不写入 seriesIdCache
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '8888', episode: 1 } })), true);
  assert.equal(p.cacheStats().series_id_entries, 0, '0-episode show must not be cached in seriesIdCache');

  // 首次查 1429 缓存 pk-old
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
  assert.equal(p.cacheStats().series_id_entries, 1);

  // 404 自愈
  p.advance(70 * 1000);
  activeKey = 'pk-v2';
  staleStatus = 404;
  const before404 = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
  assert.equal(p.httpCalls.length - before404, 3, 'Plex 404 triggers show refresh + allLeaves retry');
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 8 } })), false);

  // 200 空列表自愈
  p.advance(70 * 1000);
  activeKey = 'pk-v3';
  staleStatus = 200;
  const beforeEmpty = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
  assert.equal(p.httpCalls.length - beforeEmpty, 3, 'Plex 200+empty triggers show refresh + allLeaves retry');

  // 再次刷新直接复用 pk-v3（1 次 allLeaves 请求）
  p.advance(70 * 1000);
  const beforeReuse = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9 } })), true);
  assert.equal(p.httpCalls.length - beforeReuse, 1, 'healed Plex showKey is reused');
});

test('Plex 整剧重查成功时清理该剧已消失的旧季缓存（不残留已删季）', async () => {
  let hasSeason2 = true;
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { emby_enabled: '0' }, PLEX_CFG),
    httpGet: (url) => multiPlexLib({
      1429: {
        seasons: hasSeason2
          ? { 1: { 8: [SDR] }, 2: { 1: [SDR] } }
          : { 1: { 8: [SDR] } },
      },
    })(url),
  });

  // 首次查 S1E9：S1 和 S2 都写进内存缓存
  assert.equal(await p.hooks.should_download(payload({ media: { season: 1, episode: 9 } })), true);
  assert.equal(p.cacheStats().entries, 2);
  assert.equal(await p.hooks.should_download(payload({ media: { season: 2, episode: 1 } })), false);

  // Plex 删掉 S2；70s 后查 S1E9 触发整剧刷新 → 旧 S2 缓存应一并清除，不再误否决 S2E1
  hasSeason2 = false;
  p.advance(70 * 1000);
  assert.equal(await p.hooks.should_download(payload({ media: { season: 1, episode: 9 } })), true);
  assert.equal(p.cacheStats().entries, 1, 'deleted season S2 removed from memory cache on Plex full-series refresh');
  assert.equal(await p.hooks.should_download(payload({ media: { season: 2, episode: 1 } })), true);
});

test('Plex 整剧重查成功时保留并续期已存在的空季短缓存（60s 内再查该空季 0 HTTP）', async () => {
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { emby_enabled: '0' }, PLEX_CFG),
    httpGet: multiPlexLib({ 1429: { seasons: { 1: { 8: [SDR] } } } }),
  });

  // t=0: 查不存在的 S2E1 → 写入 S1(有集) 和 S2(空季短缓存)
  assert.equal(await p.hooks.should_download(payload({ media: { season: 2, episode: 1 } })), true);
  assert.equal(p.cacheStats().entries, 2);

  // t=70s: 查缺失的 S1E9 触发整剧刷新（Plex 仍无 S2）→ S2 空季短缓存保留并续期到 t=70s
  p.advance(70 * 1000);
  assert.equal(await p.hooks.should_download(payload({ media: { season: 1, episode: 9 } })), true);
  assert.equal(p.cacheStats().entries, 2, 'existing empty-season miss cache kept and renewed');

  // t=100s（距整剧刷新仅 30s < 60s）：再查 S2E1 直接命中续期后的空季短缓存，0 HTTP
  p.advance(30 * 1000);
  const callsBeforeS2 = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { season: 2, episode: 1 } })), true);
  assert.equal(p.httpCalls.length, callsBeforeS2, 'renewed empty-season cache serves S2 with 0 HTTP');
});

test('Emby 按季查询：未入库季（200 空列表）探活后保留有效 seriesID、记 60s 空季缓存且不伤及已缓存旧季；整剧被删则清 seriesID', async () => {
  const shows = { 1429: { id: 's-1429', seasons: { 1: { 8: [SDR] } } } };
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: multiEmbyLib(shows, { emptyOnMissingParent: true }),
  });

  // 1) 查 S1E8：缓存 S1 + seriesID(s-1429)
  assert.equal(await p.hooks.should_download(payload({ media: { season: 1, episode: 8 } })), false);
  assert.equal(p.cacheStats().entries, 1);
  assert.equal(p.cacheStats().series_id_entries, 1);

  // 2) 查未入库的 S2E1：走缓存 ID 查 ParentIndexNumber=2 → 200 [] → 轻量 Series 探活确认 ID 仍为 s-1429 → 不再重拉 Episode，保留 seriesID + S1 缓存，写 S2 空季短缓存
  const beforeS2 = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { season: 2, episode: 1 } })), true);
  assert.equal(p.httpCalls.length - beforeS2, 2, 'missing season: 1 Episode(200 []) + 1 Series probe (no redundant Episode retry)');
  assert.equal(p.cacheStats().series_id_entries, 1, 'valid seriesID preserved when season is simply absent');
  assert.equal(p.cacheStats().entries, 2, 'S1 preserved alongside S2 empty-season cache');

  // 3) 30s 内再查 S2E1 命中 S2 空季短缓存（0 HTTP），S1E8 也命中 S1 正缓存（0 HTTP）
  p.advance(30 * 1000);
  const beforeCached = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { season: 2, episode: 1 } })), true);
  assert.equal(await p.hooks.should_download(payload({ media: { season: 1, episode: 8 } })), false);
  assert.equal(p.httpCalls.length, beforeCached);

  // 4) 若整部剧从 Emby 被删除：过 60s 后查 S2E1 → Episode 200 [] → Series 探活为空 → 自动清理 seriesID 缓存
  delete shows[1429];
  p.advance(40 * 1000);
  assert.equal(await p.hooks.should_download(payload({ media: { season: 2, episode: 1 } })), true);
  assert.equal(p.cacheStats().series_id_entries, 0, 'deleted series evicts seriesIdCache on 200 [] probe');
});

// ─── in-flight 并发复用（singleflight） ────────────────────────────────────────

test('Emby 同季并发复用同一在途 Promise；不同季各自独立按季并发互不阻塞与覆盖', async () => {
  const lib = multiEmbyLib({
    1429: { seasons: { 1: { 8: [SDR], 9: [SDR] }, 2: { 1: [SDR] } } },
  });
  const pendingBySeason = {};
  const p = load({
    config: flowCfg({ resolution: { op: '==' }, hdr: { op: '==' } }),
    httpGet: (url) => {
      const m = /IncludeItemTypes=Episode.*ParentIndexNumber=(\d+)/.exec(url);
      if (m) {
        const sn = m[1];
        return new Promise((resolve) => {
          pendingBySeason[sn] = () => resolve(lib(url));
        });
      }
      return lib(url);
    },
  });

  // 三个并发请求命中同一季 S1（不同标签/不同集）+ 一个并发请求命中 S2
  const p1 = p.hooks.should_download(payload({ media: { season: 1, episode: 8 }, tags: { hdr: '无' } }));
  const p2 = p.hooks.should_download(payload({ media: { season: 1, episode: 8 }, tags: { hdr: 'HDR' } }));
  const p3 = p.hooks.should_download(payload({ media: { season: 1, episode: 9 }, tags: { hdr: '无' } }));
  const p4 = p.hooks.should_download(payload({ media: { season: 2, episode: 1 }, tags: { hdr: '无' } }));

  for (let i = 0; i < 20 && (!pendingBySeason['1'] || !pendingBySeason['2']); i++) await Promise.resolve();
  assert.equal(typeof pendingBySeason['1'], 'function');
  assert.equal(typeof pendingBySeason['2'], 'function');
  const s1EpCalls = p.httpCalls.filter((u) => u.indexOf('ParentIndexNumber=1') >= 0).length;
  const s2EpCalls = p.httpCalls.filter((u) => u.indexOf('ParentIndexNumber=2') >= 0).length;
  assert.equal(s1EpCalls, 1, '3 concurrent calls for S1 share 1 Episode HTTP');
  assert.equal(s2EpCalls, 1, 'S2 runs independently with 1 Episode HTTP');

  pendingBySeason['1']();
  pendingBySeason['2']();
  assert.deepEqual(await Promise.all([p1, p2, p3, p4]), [false, true, false, false]);
  assert.equal(p.cacheStats().entries, 2);
});

test('跨剧并发互不阻塞；同剧第 1 个超时(late)时，较晚到达的第 2 个仍可通过共享在途请求及时否决', async () => {
  const shows = {
    1429: { seasons: { 1: { 8: [SDR] } } },
    9999: { seasons: { 1: { 1: [SDR] } } },
  };
  const lib = multiEmbyLib(shows);
  let release1429 = null;
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('ParentId=s-1429') >= 0) {
        return new Promise((resolve) => { release1429 = () => resolve(lib(url)); });
      }
      return lib(url);
    },
  });

  // t=0: 1429 开始挂起
  const first1429 = p.hooks.should_download(payload({ media: { tmdb_id: '1429', episode: 8 } }));
  for (let i = 0; i < 20 && !release1429; i++) await Promise.resolve();

  // 9999 不受 1429 挂起影响，立刻完成否决
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '9999', episode: 1 } })), false);

  // t=2000ms: 第二个 1429 进来搭便车
  p.advance(2000);
  const second1429 = p.hooks.should_download(payload({ media: { tmdb_id: '1429', episode: 8 } }));

  // t=3500ms: Emby 回包（对 first 已超 3s → 记 late 但仍返回真实裁决 false；对 second 仅 1.5s → 按时 veto！）
  p.advance(1500);
  release1429();
  const [r1, r2] = await Promise.all([first1429, second1429]);
  assert.equal(r1, false, 'first caller exceeded 3s: returns true verdict false while counting late');
  assert.equal(r2, false, 'second caller finished within 1.5s and vetoes via shared in-flight');
  assert.equal(p.counters().late, 1);
  assert.equal(p.counters().vetoed, 2); // 9999 + second1429（first1429 走 late 不计 vetoed）
});

// ─── 配置实时刷新（/flows）+ 30s 定时兜底 + 改后端自动清缓存 ─────────────────────

test('配置同步：网页保存后调 /flows 立即生效；绕开 UI 改库经 30s 后台定时刷新兜底生效，且改 emby_url 自动清缓存', async () => {
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: embyLib([SDR]),
    flows: [{ id: 'f1', name: 'Flow 1' }],
  });
  assert.equal(p.registeredIntervals(), 1, '30s fallback config refresh interval registered');

  // 先预热缓存
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.cacheStats().entries, 1);

  // 模拟 UI 通过宿主 FC.config.put 禁用 f1，随后 UI 调 /flows → 立刻生效
  p.cfg.flow_f1_enabled = '0';
  assert.equal(await p.hooks.should_download(payload()), false, 'before /flows, hot path reads memory snapshot');
  await p.apis['/flows']({ method: 'GET', body: '', query: {} });
  assert.equal(await p.hooks.should_download(payload()), true, 'after /flows, disabled flow takes effect immediately');

  // 模拟外部直接改底层库：重新启用 f1 且更换 emby_url → 跑 30s 定时器 + 分步读完后自动生效并清空旧 Emby 缓存
  p.cfg.flow_f1_enabled = '1';
  p.cfg.emby_url = 'http://emby-new.local';
  await p.runIntervals();
  await p.runTimers();
  assert.equal(p.cacheStats().entries, 0, 'changing emby_url clears memory cache automatically');
  assert.equal(p.cacheStats().series_id_entries, 0);
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.ok(p.httpCalls[p.httpCalls.length - 1].startsWith('http://emby-new.local'));
});

test('旧宿主没有 setTimeout/setInterval 时仍正常工作并使用纯内存缓存', async () => {
  const p = load({
    noSetTimeout: true,
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: embyLib([SDR]),
  });
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.pendingTimers(), 0);
  assert.deepEqual(p.cacheKeys(), []);
  const httpCallsAfterFirst = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.httpCalls.length, httpCallsAfterFirst);
});

// ─── hdr / dv：宿主真实形态（G1） ──────────────────────────────────────────────

test('SDR 库遇 HDR 种子（tags.hdr="HDR"）→ 放行（库里没有 HDR 版）', async () => {
  const p = load({ config: flowCfg({ resolution: { op: '==' }, hdr: { op: '==' } }), httpGet: embyLib([SDR]) });
  assert.equal(await p.hooks.should_download(payload({ tags: { hdr: 'HDR' } })), true);
  assert.equal(p.counters().allowed_no_match, 1);
});

test('HDR 库遇 HDR 种子 → 否决（同规格已在库）', async () => {
  const p = load({ config: flowCfg({ resolution: { op: '==' }, hdr: { op: '==' } }), httpGet: embyLib([HDR10]) });
  assert.equal(await p.hooks.should_download(payload({ tags: { hdr: 'HDR' } })), false);
});

test('种子字典值（HDR10 / HDR10+ / hdr，大小写不敏感）都算「是」', async () => {
  for (const v of ['HDR10', 'HDR10+', 'hdr', ' Hdr ']) {
    const p = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([HDR10]) });
    assert.equal(await p.hooks.should_download(payload({ tags: { hdr: v } })), false, v);
  }
});

test('"无" / none / no / false / 0 都算「否」：SDR 库遇非 HDR 种子 → 否决；HDR 库遇非 HDR 种子 → 放行', async () => {
  for (const v of ['无', 'none', 'NO', 'false', '0', false]) {
    const sdr = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([SDR]) });
    assert.equal(await sdr.hooks.should_download(payload({ tags: { hdr: v } })), false, 'sdr lib, hdr=' + JSON.stringify(v));
    const hdr = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([HDR10]) });
    assert.equal(await hdr.hooks.should_download(payload({ tags: { hdr: v } })), true, 'hdr lib, hdr=' + JSON.stringify(v));
  }
});

test('"无" 是有值的「否」：不触发 tag_empty 短路（会去查库）', async () => {
  const p = load({ config: flowCfg({ hdr: { op: '==' }, dv: { op: '==' } }), httpGet: embyLib([SDR]) });
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.counters().allowed_tag_empty, 0);
  assert.ok(p.httpCalls.length > 0);
});

test('hdr 为空串（宿主没算出 tags）→ tag_empty 短路放行，不查库', async () => {
  const p = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([SDR]) });
  assert.equal(await p.hooks.should_download(payload({ tags: { hdr: '' } })), true);
  assert.equal(p.counters().allowed_tag_empty, 1);
  assert.equal(p.httpCalls.length, 0);
});

test('dv：DolbyVision 种子遇杜比视界库副本 → 否决；遇 HDR10（非 DV）副本 → 放行', async () => {
  const dovi = load({ config: flowCfg({ dv: { op: '==' } }), httpGet: embyLib([DOVI]) });
  assert.equal(await dovi.hooks.should_download(payload({ tags: { dv: 'DolbyVision' } })), false);
  const hdr = load({ config: flowCfg({ dv: { op: '==' } }), httpGet: embyLib([HDR10]) });
  assert.equal(await hdr.hooks.should_download(payload({ tags: { dv: 'DolbyVision' } })), true);
});

test('/check POST mock：hdr 字符串与布尔两种写法结论一致', async () => {
  const p = load({ config: flowCfg({}) });
  const run = async (hdrTag, libHdr) => JSON.parse(JSON.stringify(await p.apis['/check']({ method: 'POST', query: {},
    body: JSON.stringify({ mock_copies: [{ height: 1080, hdr: libHdr }], tags: { hdr: hdrTag }, dims: { hdr: { op: '==' } } }) })));
  assert.equal((await run('HDR', false)).would_decision, 'allow');
  assert.equal((await run(true, false)).would_decision, 'allow');
  assert.equal((await run('HDR', true)).would_decision, 'veto');
  assert.equal((await run('无', false)).would_decision, 'veto');
  assert.equal((await run(false, false)).would_decision, 'veto');
});

test('/stats 带 late 计数、cache 用量和 cache_max_mb 配置', () => {
  const p = load({ config: Object.assign(flowCfg({}), { late: '3', cache_max_mb: '16' }) });
  assert.equal(p.counters().late, 3);
  assert.equal(p.stats().config.cache_max_mb, 16);
  assert.equal(p.cacheStats().max_bytes, 16 * 1024 * 1024);
});

// ─── 8：Emby / Plex 请求失败计入 allowed_error ─────────────────────────────────

const PLEX_CFG = { plex_enabled: '1', plex_url: 'http://plex.local', plex_token: 't' };

function plexEmpty(url) {
  if (url.indexOf('plex.local') >= 0) return resp({ MediaContainer: { Metadata: [] } });
  return null;
}

test('Plex 返回 5xx → allowed_error（不是 allowed_not_in_lib），不写缓存，plex_last_error 记原因', async () => {
  const p = load({ config: Object.assign(flowCfg({ resolution: { op: '==' } }), { emby_enabled: '0' }, PLEX_CFG),
    httpGet: () => resp('', 502) });
  assert.equal(await p.hooks.should_download(payload()), true);
  assert.equal(p.counters().allowed_error, 1);
  assert.equal(p.counters().allowed_not_in_lib, 0);
  assert.equal(p.cacheStats().entries, 0);
  assert.equal(p.stats().errors.plex_last_error, 'status=502');
  await p.runTimers();
  assert.equal(p.cfg.plex_last_error, 'status=502');
});

test('Emby 失败、Plex 正常但没找到 → 计 allowed_error；Plex 独立缓存写入，下次仅重试 Emby', async () => {
  const p = load({ config: Object.assign(flowCfg({ resolution: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => { if (url.indexOf('emby.local') >= 0) throw new Error('http GET x: timeout'); return plexEmpty(url); } });
  assert.equal(await p.hooks.should_download(payload()), true);
  assert.equal(p.counters().allowed_error, 1);
  assert.equal(p.counters().allowed_not_in_lib, 0);
  assert.equal(p.cacheStats().entries, 1, 'Plex clean miss is cached independently while failed Emby is not');

  // 60s 短缓存内再次查询：Plex 命中缓存 0 HTTP，只重试失败的 Emby
  const plexCallsBefore = p.httpCalls.filter((u) => u.indexOf('plex.local') >= 0).length;
  assert.equal(await p.hooks.should_download(payload()), true);
  assert.equal(p.httpCalls.filter((u) => u.indexOf('plex.local') >= 0).length, plexCallsBefore, 'Plex not re-queried within 60s');
});

test('Emby 与 Plex 都正常查完、都没有这一集 → allowed_not_in_lib 并各自写内存缓存（与失败区分开）', async () => {
  const p = load({ config: Object.assign(flowCfg({ resolution: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => (url.indexOf('emby.local') >= 0 ? embyLib({ 9: [SDR] })(url) : plexEmpty(url)) });
  assert.equal(await p.hooks.should_download(payload()), true);
  assert.equal(p.counters().allowed_not_in_lib, 1);
  assert.equal(p.counters().allowed_error, 0);
  assert.equal(p.cacheStats().entries, 2, 'each backend caches its own clean season result');
  const callsAfterFirst = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload()), true);
  assert.equal(p.httpCalls.length, callsAfterFirst, 'both backends hit short negative cache (0 HTTP)');
});

test('2B：Plex 找剧耗 2600ms 仍继续发 allLeaves 预热缓存（3s 内直接否决；超 3s 记 late 并预热供下次 0 HTTP 命中）', async () => {
  let p;
  const plex = multiPlexLib({ 1429: { seasons: { 1: { 8: [SDR] } } } });
  p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { emby_enabled: '0' }, PLEX_CFG),
    httpGet: (url) => {
      if (url.indexOf('/library/all') >= 0) p.advance(2600);
      if (url.indexOf('allLeaves') >= 0) p.advance(500);
      return plex(url);
    },
  });
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.counters().late, 1);
  assert.equal(p.counters().vetoed, 0);
  assert.equal(p.counters().allowed_error, 0);
  assert.ok(p.httpCalls.some((u) => u.indexOf('allLeaves') >= 0), 'allLeaves still fires to warm Plex cache');
  assert.equal(p.cacheStats().entries, 1);
  assert.equal(p.cacheStats().series_id_entries, 1);

  const callsAfterWarm = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.httpCalls.length, callsAfterWarm, 'subsequent Plex query hits warmed cache with 0 HTTP');
});

// ─── 双后端并行竞速（方案 B）与按后端独立缓存 ──────────────────────────────────────

test('双后端并行：Emby 命中、Plex 挂起超 3.5s → Emby 立刻否决（不 late），后续走 Emby 缓存 0 HTTP', async () => {
  let releasePlex = null;
  const emby = embyLib([SDR]);
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => {
      if (url.indexOf('plex.local') >= 0) {
        return new Promise((_, reject) => {
          releasePlex = () => reject(new Error('http GET plex: context deadline exceeded'));
        });
      }
      return emby(url);
    },
  });

  // 首次：Emby 立刻返回否决，不等挂起的 Plex
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.counters().vetoed, 1);
  assert.equal(p.counters().late, 0);
  assert.equal(p.cacheStats().entries, 1, 'Emby season cached immediately');

  // 后续 2 次在 Plex 还没返回时仍直接命中 Emby 缓存 0 HTTP
  const callsAfter1 = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.httpCalls.length, callsAfter1, 'subsequent hits served from Emby cache with 0 HTTP');
  assert.equal(p.counters().vetoed, 3);

  // 后台挂起的 Plex 最终超 3.5s 失败：不产生未捕获异常、不影响已返回结果
  p.advance(3500);
  releasePlex();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(p.counters().late, 0);
});

test('双后端并行对称性：Plex 命中、Emby 挂起超 3.5s → Plex 立刻否决（不 late），后续走 Plex 缓存 0 HTTP', async () => {
  let releaseEmby = null;
  const plex = multiPlexLib({ 1429: { seasons: { 1: { 8: [SDR] } } } });
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => {
      if (url.indexOf('emby.local') >= 0) {
        return new Promise((_, reject) => {
          releaseEmby = () => reject(new Error('http GET emby: context deadline exceeded'));
        });
      }
      return plex(url);
    },
  });

  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.counters().vetoed, 1);
  assert.equal(p.counters().late, 0);
  const callsAfter1 = p.httpCalls.length;

  // Plex 缓存已命中 → 后续请求对称短路，不查 Emby 也不查 Plex
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.httpCalls.length, callsAfter1);

  p.advance(3500);
  releaseEmby();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(p.counters().late, 0);
});

test('双后端容错：一端快速 502、另一端命中 → 仍正常否决且健康端写缓存（第 2 次 0 HTTP）', async () => {
  // Emby 命中 + Plex 502
  const p1 = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => (url.indexOf('plex.local') >= 0 ? resp('', 502) : embyLib([SDR])(url)),
  });
  assert.equal(await p1.hooks.should_download(payload()), false);
  assert.equal(p1.cacheStats().entries, 1);
  const c1 = p1.httpCalls.length;
  assert.equal(await p1.hooks.should_download(payload()), false);
  assert.equal(p1.httpCalls.length, c1, '2nd request hits Emby cache (0 HTTP, does not hammer dead Plex)');

  // Emby 502 + Plex 命中
  const plex = multiPlexLib({ 1429: { seasons: { 1: { 8: [SDR] } } } });
  const p2 = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => (url.indexOf('emby.local') >= 0 ? resp('', 502) : plex(url)),
  });
  assert.equal(await p2.hooks.should_download(payload()), false);
  assert.equal(p2.cacheStats().entries, 1);
  const c2 = p2.httpCalls.length;
  assert.equal(await p2.hooks.should_download(payload()), false);
  assert.equal(p2.httpCalls.length, c2, '2nd request hits Plex cache (0 HTTP, does not hammer dead Emby)');
});

test('双后端互补：单集 Emby 只有 SDR、Plex 有 HDR → 遇 HDR 种子照常否决；合集 Emby 1-20 + Plex 21-40 合并整包否决', async () => {
  const emby = multiEmbyLib({ 1429: { seasons: { 1: matchingBatch(1, 20) } } });
  const plexEpisodes = {};
  for (let ep = 21; ep <= 40; ep++) plexEpisodes[ep] = [SDR];
  plexEpisodes[8] = [HDR10];
  const plex = multiPlexLib({ 1429: { seasons: { 1: plexEpisodes } } });

  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' }, hdr: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => (url.indexOf('emby.local') >= 0 ? emby(url) : plex(url)),
  });

  // 单集 S1E8 HDR：Emby 是 SDR 不匹配，Plex 有 HDR → 否决
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 8 }, tags: { hdr: 'HDR' } })), false);
  assert.equal(p.cacheStats().entries, 2);
  const callsAfterSingle = p.httpCalls.length;

  // 合集 S1E1-40 SDR：Emby 缓存有 1-20（SDR），Plex 缓存有 21-40（SDR）→ 两端缓存合并覆盖全部 40 集，0 HTTP 整包否决！
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 40 }, tags: { hdr: '无' } })), false);
  assert.equal(p.httpCalls.length, callsAfterSingle, 'combined Emby+Plex positive caches veto 1-40 with 0 HTTP');

  // 合集 S1E1-45 SDR：两端共有 1-40、缺 41-45 → 60s 短缓存内直接返回 1-40 bitmap（0 HTTP）
  const partial = await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 45 }, tags: { hdr: '无' } }));
  assert.equal(typeof partial, 'object');
  assertBitmapRange(partial.have_bitmap, 1, 40, 45);
  assert.equal(p.httpCalls.length, callsAfterSingle);
});

test('合集双后端并行：Emby 已覆盖 1-40、Plex 挂起超 3.5s → Emby 立刻整包否决不等 Plex', async () => {
  let releasePlex = null;
  const emby = multiEmbyLib({ 1429: { seasons: { 1: matchingBatch(1, 40) } } });
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => {
      if (url.indexOf('plex.local') >= 0) {
        return new Promise((_, reject) => {
          releasePlex = () => reject(new Error('plex hang'));
        });
      }
      return emby(url);
    },
  });

  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 40 } })), false);
  assert.equal(p.counters().vetoed, 1);
  assert.equal(p.counters().late, 0);
  p.advance(3500);
  releasePlex();
  for (let i = 0; i < 10; i++) await Promise.resolve();
});

test('合集：正缓存过 60s 后重查遇 502，仍回退到有效正缓存返回部分 bitmap 并记排查日志（与单集一致）', async () => {
  let down = false;
  const emby = embyLib(matchingBatch(1, 10));
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => (down ? resp('', 502) : emby(url)),
  });

  // t=0: 查 1-12 集，命中 1-10 集，返回 bitmap /wM=
  const r0 = await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 12 } }));
  assert.equal(typeof r0, 'object');
  assert.equal(r0.have_bitmap, '/wM=');
  assertBitmapRange(r0.have_bitmap, 1, 10, 12);

  // t=120s（过 60s 短缓存、仍在 3600s 正缓存期内）Emby 返回 502
  p.advance(120 * 1000);
  down = true;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 5 } })), false, 'single ep5 vetoed from positive cache');

  const r1 = await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 12 } }));
  assert.equal(typeof r1, 'object');
  assert.equal(r1.have_bitmap, '/wM=', 'batch falls back to valid positive cache bitmap instead of redownloading 1-10');
  assert.equal(p.counters().allowed_error, 0);
  assert.ok(p.logs.some((l) => l[0] === 'warn' && /falling back to valid memory cache \(age=120s\)/.test(l[1]) && /status_502/.test(l[1])),
    'warn log records fallback reason and cache age');
  assert.ok(p.logs.some((l) => l[0] === 'info' && /cache_fallback=emby/.test(l[1])),
    'batch decision log marks cache_fallback=emby');
});

test('合集双后端：Emby 旧缓存未贡献命中集且刷新 502、命中的集全来自 Plex → 不误打 cache_fallback=emby 与回退 warn', async () => {
  let embyDown = false;
  const plex = multiPlexLib({ 1429: { seasons: { 1: matchingBatch(1, 5) } } });
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), PLEX_CFG),
    httpGet: (url) => {
      if (url.indexOf('emby.local') >= 0) {
        if (embyDown) return resp('', 502);
        return resp({ Items: [] }); // Emby 里原本就没有这部剧（空缓存）
      }
      return plex(url);
    },
  });

  // t=0: Emby 空缓存，Plex 有 1-5 集
  const r0 = await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 12 } }));
  assert.equal(typeof r0, 'object');
  assertBitmapRange(r0.have_bitmap, 1, 5, 12);

  // t=120s: Emby 502，Plex 正常返回 1-5 集；Emby 旧缓存为空未贡献命中集，不该标 cache_fallback=emby
  p.advance(120 * 1000);
  embyDown = true;
  p.logs.length = 0;
  const r1 = await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 12 } }));
  assert.equal(typeof r1, 'object');
  assertBitmapRange(r1.have_bitmap, 1, 5, 12);
  assert.ok(!p.logs.some((l) => /cache_fallback=/.test(l[1])), 'empty stale cache must not be logged as cache_fallback');
  assert.ok(!p.logs.some((l) => l[0] === 'warn' && /falling back to valid memory cache/.test(l[1])),
    'no fallback warn when stale cache contributed 0 matching episodes');
});

// ─── G1 补漏：SDR / HLG / HDR Vivid；14：种子 dv 为「是」时 hdr 也算「是」 ──────────

test('SDR 是「否」：SDR 种子遇 SDR 副本 → 否决；遇 HDR10 副本 → 放行', async () => {
  for (const v of ['SDR', 'sdr', ' Sdr ']) {
    const sdr = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([SDR]) });
    assert.equal(await sdr.hooks.should_download(payload({ tags: { hdr: v } })), false, 'sdr lib, hdr=' + v);
    const hdr = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([HDR10]) });
    assert.equal(await hdr.hooks.should_download(payload({ tags: { hdr: v } })), true, 'hdr lib, hdr=' + v);
  }
});

test('HLG / HDR Vivid 是「是」：遇 HDR 副本 → 否决；遇 SDR 副本 → 放行', async () => {
  for (const v of ['HLG', 'HDR Vivid', 'hdr vivid']) {
    const hdr = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([HDR10]) });
    assert.equal(await hdr.hooks.should_download(payload({ tags: { hdr: v } })), false, 'hdr lib, hdr=' + v);
    const sdr = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([SDR]) });
    assert.equal(await sdr.hooks.should_download(payload({ tags: { hdr: v } })), true, 'sdr lib, hdr=' + v);
  }
});

test('14：只带 DV 关键字的种子（hdr="无", dv="DV"）按 HDR 算——配 hdr+dv 两维遇 DOVI 副本 → 否决', async () => {
  const p = load({ config: flowCfg({ hdr: { op: '==' }, dv: { op: '==' } }), httpGet: embyLib([DOVI]) });
  assert.equal(await p.hooks.should_download(payload({ tags: { hdr: '无', dv: 'DV' } })), false);
});

test('14：只配 hdr 维度，dv="DolbyVision" 的种子遇 SDR 副本 → 放行；遇 HDR10 副本 → 否决', async () => {
  const sdr = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([SDR]) });
  assert.equal(await sdr.hooks.should_download(payload({ tags: { hdr: '无', dv: 'DolbyVision' } })), true);
  const hdr = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([HDR10]) });
  assert.equal(await hdr.hooks.should_download(payload({ tags: { hdr: '无', dv: 'DolbyVision' } })), false);
});

test('14：dv 为「否」时 hdr 保持原值（hdr="无", dv="无" 遇 HDR10 副本 → 放行）', async () => {
  const p = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib([HDR10]) });
  assert.equal(await p.hooks.should_download(payload({ tags: { hdr: '无', dv: '无' } })), true);
});

test('14：合集路径同样按 dv→hdr 归一（全部集都是 HDR10 副本 → 整包否决）', async () => {
  const p = load({ config: flowCfg({ hdr: { op: '==' } }), httpGet: embyLib({ 9: [HDR10], 10: [HDR10] }) });
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 9, episode_end: 10 }, tags: { hdr: '无', dv: 'DV' } })), false);
});

test('14：/check POST mock 的结论与明细同样按 dv→hdr 归一', async () => {
  const p = load({ config: flowCfg({}) });
  const r = JSON.parse(JSON.stringify(await p.apis['/check']({ method: 'POST', query: {},
    body: JSON.stringify({ mock_copies: [{ height: 1080, hdr: true, dv: true }], tags: { hdr: '无', dv: 'DV' }, dims: { hdr: { op: '==' } } }) })));
  assert.equal(r.would_decision, 'veto');
  assert.equal(r.copies[0].dims.hdr.tag_value, true);
  assert.equal(r.copies[0].dims.hdr.match, true);
});

// ─── 升级自 <= 0.4.1 的旧版库缓存分步清理 ───────────────────────────────────────

function legacyCacheEntries(n, tsOf) {
  const out = {};
  for (let i = 0; i < n; i++) {
    out['lib_cache_tv_' + (5000 + i) + '_s1_e1'] = JSON.stringify({ copies: [], source: 'emby', ts: tsOf(i) });
  }
  return out;
}

test('升级自 0.4.1 / 0.3.x（500 配额已满）：启动同步删 10 个立释配额，其余后台分步删光并写 cache_gen=3', async () => {
  const start = Date.UTC(2026, 8, 25, 0, 0, 0);
  const s0 = Math.floor(start / 1000);
  const base = flowCfg({ resolution: { op: '==' } });
  const legacyCount = 500 - Object.keys(base).length - 2; // 留 2 个给 vetoed + cache_gen="2"
  const cfg = Object.assign({}, base, { vetoed: '7', cache_gen: '2' }, legacyCacheEntries(legacyCount, () => s0 - 10));
  assert.equal(Object.keys(cfg).length, 500);

  const p = load({ config: cfg, startMs: start, httpGet: embyLib({ 9: [SDR] }) });
  // 启动同步只删 10 个（避免慢库上撞 10s 启动超时），同时已经腾出 10 个配额
  assert.equal(p.deletes.length, 10, 'startup deletes at most 10 legacy keys synchronously');
  assert.equal(p.cfg.vetoed, '7', 'non-cache keys untouched');
  assert.equal(p.cfg.flow_f1_enabled, '1');

  // 即使后台还没清完，should_download 与统计落盘都不再撞 500 配额
  assert.equal(await p.hooks.should_download(payload()), true);
  await p.runTimers();
  assert.deepEqual(p.cacheKeys(), [], 'all legacy lib_cache_* keys removed after background cleanup');
  assert.equal(p.cfg.cache_gen, '3');
  assert.equal(p.counters().should_download_seen, 1);
  assert.equal(p.cfg.should_download_seen, '1');
  assert.ok(p.logs.some((l) => /removed \d+ legacy cache keys/.test(l[1])));
});

test('已是 cache_gen=3 时启动不再扫删旧缓存', () => {
  const p = load({ config: Object.assign(flowCfg({}), { cache_gen: '3' }) });
  assert.equal(p.deletes.length, 0);
  assert.equal(p.pendingTimers(), 0);
});

test('旧宿主没有 config.delete 时不报错、不写 cache_gen，仍用纯内存缓存工作', async () => {
  const start = Date.UTC(2026, 8, 25, 0, 0, 0);
  const s0 = Math.floor(start / 1000);
  const p = load({
    noConfigDelete: true,
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), legacyCacheEntries(3, () => s0 - 2 * HOUR)),
    startMs: start,
    httpGet: embyLib([SDR]),
  });
  assert.equal(p.cfg.cache_gen, undefined);
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.cacheStats().entries, 1);
  assert.equal(p.cacheKeys().length, 3, 'no new lib_cache_* keys added to DB');
});

// ─── 异步 config.*Async、3B 响应瘦身与截断单季降级、4.1 详细错误日志 & 4A 静默 flow_disabled ──

test('异步 config.*Async：后台配置刷新、计数器落盘与旧缓存清理优先走 async API，且 listAsync 报错不清空内存 flow 配置', async () => {
  let failList = false;
  const start = Date.UTC(2026, 8, 25, 0, 0, 0);
  const s0 = Math.floor(start / 1000);
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { cache_gen: '2' }, legacyCacheEntries(12, () => s0 - 10)),
    startMs: start,
    httpGet: embyLib([SDR]),
    onConfigList: () => { if (failList) throw new Error('db temporary blip'); },
  });

  // 触发一次 should_download 生成脏计数器，然后跑所有后台定时器（包含剩余 2 个旧缓存清理 + 统计落盘）
  assert.equal(await p.hooks.should_download(payload()), false);
  await p.runTimers();
  assert.ok(p.asyncConfigCalls.some((c) => c.op === 'deleteAsync'), 'legacy cleanup uses config.deleteAsync');
  assert.ok(p.asyncConfigCalls.some((c) => c.op === 'setAsync' && c.key === 'vetoed'), 'stats flush uses config.setAsync');

  // 后台配置刷新优先走 listAsync + getAsync
  const asyncBefore = p.asyncConfigCalls.length;
  await p.runIntervals();
  await p.runTimers();
  const refreshOps = p.asyncConfigCalls.slice(asyncBefore).map((c) => c.op);
  assert.ok(refreshOps.includes('listAsync'), 'background refresh uses config.listAsync');
  assert.ok(refreshOps.includes('getAsync'), 'background refresh uses config.getAsync');

  // DB listAsync 失败时中止本轮刷新，不清空已加载的 parsedFlowConfigs（f1 仍正常否决）
  failList = true;
  await p.runIntervals();
  await p.runTimers();
  assert.equal(await p.hooks.should_download(payload()), false, 'flow config preserved after listAsync failure');
  assert.ok(p.logs.some((l) => l[0] === 'warn' && /background config list failed/.test(l[1])));
});

test('旧宿主无 config.*Async 时（noAsyncConfig=true）后台刷新与统计落盘平滑回退同步 config.*', async () => {
  const p = load({
    noAsyncConfig: true,
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: embyLib([SDR]),
  });
  assert.equal(await p.hooks.should_download(payload()), false);
  p.cfg.flow_f1_enabled = '0';
  await p.runIntervals();
  await p.runTimers();
  assert.equal(p.asyncConfigCalls.length, 0);
  assert.equal(p.cfg.vetoed, '1');
  assert.equal(await p.hooks.should_download(payload()), true, 'sync fallback refresh still works');
});

test('2B 自愈软预算：缓存的 seriesID 返回 404 且已超 2500ms 时不再发起第二轮重查，日志带 reason=deadline 与 err=emby:deadline', async () => {
  let stale = false;
  let p;
  p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (stale && url.indexOf('ParentId=s1') >= 0) {
        p.advance(2600);
        return resp('', 404);
      }
      return embyLib({ 9: [SDR] })(url);
    },
  });
  // 首次查 ep8（缺失）写入 seriesID=s1 缓存
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 8 } })), true);
  assert.equal(p.cacheStats().series_id_entries, 1);

  // 70s 后短缓存过期，seriesID 失效 404 且耗 2600ms → 删旧 ID 但不再重查 Series
  p.advance(70 * 1000);
  stale = true;
  p.logs.length = 0;
  const callsBefore = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 8 } })), true);
  assert.equal(p.httpCalls.length - callsBefore, 1, 'no self-heal retry past soft budget');
  assert.equal(p.cacheStats().series_id_entries, 0, 'stale seriesID evicted');
  assert.equal(p.counters().allowed_error, 1);
  assert.ok(p.logs.some((l) => l[0] === 'info' && /reason=deadline/.test(l[1]) && /err=emby:deadline/.test(l[1])));
});

test('3B：Emby 请求全部带瘦身参数（EnableImages/EnableUserData/EnableTotalRecordCount=false）', async () => {
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('IncludeItemTypes=Movie') >= 0) {
        return resp({ Items: [{ ProviderIds: { Tmdb: '555' }, MediaSources: [{ Container: 'mkv', MediaStreams: [{ Type: 'Video', Height: 1080, Width: 1920, Codec: 'hevc', BitDepth: 10, VideoRange: 'SDR' }] }] }] });
      }
      return embyLib([SDR])(url);
    },
  });
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '555', tmdb_type: 'movie', season: 0, episode: 0 } })), false);
  assert.equal(p.httpCalls.length, 3);
  for (const u of p.httpCalls) {
    assert.ok(u.indexOf('EnableImages=false') >= 0, 'missing EnableImages=false: ' + u);
    assert.ok(u.indexOf('EnableUserData=false') >= 0, 'missing EnableUserData=false: ' + u);
    assert.ok(u.indexOf('EnableTotalRecordCount=false') >= 0, 'missing EnableTotalRecordCount=false: ' + u);
  }
});

test('3B：Emby 默认按 /emby/Items?ParentIndexNumber=N 单季查询（0 次整剧请求），多季并发互不覆盖且复用 seriesID', async () => {
  const singleSeasonCalls = [];
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('IncludeItemTypes=Series') >= 0) {
        return resp({ Items: [{ Id: 'conan-id', ProviderIds: { Tmdb: '30983' } }] });
      }
      const m = /ParentId=conan-id&.*IncludeItemTypes=Episode.*ParentIndexNumber=(\d+)/.exec(url);
      if (m) {
        const sn = Number(m[1]);
        singleSeasonCalls.push(sn);
        assert.ok(url.indexOf('/emby/Items?') >= 0, 'single-season fallback uses /emby/Items');
        assert.ok(url.indexOf('EnableImages=false') >= 0, 'single-season fallback includes lite params');
        if (sn === 1) {
          return resp({ Items: [{ ParentIndexNumber: 1, IndexNumber: 8, MediaSources: [{ Container: 'mkv', MediaStreams: [{ Type: 'Video', Height: 1080, Width: 1920, Codec: 'hevc', BitDepth: 10, VideoRange: 'SDR' }] }] }] });
        }
        if (sn === 2) {
          return resp({ Items: [{ ParentIndexNumber: 2, IndexNumber: 3, MediaSources: [{ Container: 'mkv', MediaStreams: [{ Type: 'Video', Height: 1080, Width: 1920, Codec: 'hevc', BitDepth: 10, VideoRange: 'SDR' }] }] }] });
        }
        return resp({ Items: [] });
      }
      if (url.indexOf('IncludeItemTypes=Episode') >= 0) {
        return resp('{"Items":[', 200, { truncated: true });
      }
      return resp('', 404);
    },
  });

  // 并发查 S1E8 和 S2E3：共享 1 次整剧探测（truncated），随后各自走独立单季查询，互不擦除缓存
  const [r1, r2] = await Promise.all([
    p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 1, episode: 8 } })),
    p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 2, episode: 3 } })),
  ]);
  assert.equal(r1, false, 'S1E8 vetoed via single-season fallback');
  assert.equal(r2, false, 'S2E3 vetoed via single-season fallback');
  assert.deepEqual(singleSeasonCalls.slice().sort(), [1, 2]);
  assert.equal(p.cacheStats().entries, 2, 'both S1 and S2 cached without reconciling each other away');
  assert.equal(p.cacheStats().series_id_entries, 1);
  assert.equal(p.stats().errors.emby_last_error, '', 'successful single-season fallback does not pollute emby_last_error');

  // S1 和 S2 均命中内存缓存（0 HTTP）
  const callsAfter = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 1, episode: 8 } })), false);
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 2, episode: 3 } })), false);
  assert.equal(p.httpCalls.length, callsAfter);

  // 查 S3（未缓存）：因为已知该剧超 5MiB 且缓存了 seriesID，直接走单季接口（不再白拉 5MiB 整剧），且不抹掉 S1/S2 缓存
  const fullEpCallsBefore = p.httpCalls.filter((u) => u.indexOf('IncludeItemTypes=Episode') >= 0 && u.indexOf('ParentIndexNumber=') < 0).length;
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 3, episode: 1 } })), true);
  const fullEpCallsAfter = p.httpCalls.filter((u) => u.indexOf('IncludeItemTypes=Episode') >= 0 && u.indexOf('ParentIndexNumber=') < 0).length;
  assert.equal(fullEpCallsAfter, fullEpCallsBefore, 'subsequent season skips doomed 5MiB full-series fetch');
  assert.equal(p.cacheStats().entries, 3, 'S1 and S2 preserved alongside S3 empty cache');
});

test('3B：Plex 截断响应与损坏 JSON（含 null/非对象）按错误处理，计 allowed_error、写 last_error、不污染缓存', async () => {
  const plexTrunc = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { emby_enabled: '0' }, PLEX_CFG),
    httpGet: () => resp('{"MediaContainer":', 200, { truncated: true }),
  });
  assert.equal(await plexTrunc.hooks.should_download(payload()), true);
  assert.equal(plexTrunc.counters().allowed_error, 1);
  assert.equal(plexTrunc.counters().allowed_not_in_lib, 0);
  assert.equal(plexTrunc.cacheStats().entries, 0);
  assert.equal(plexTrunc.stats().errors.plex_last_error, 'response_truncated');
  assert.ok(plexTrunc.logs.some((l) => l[0] === 'info' && /reason=lib_error/.test(l[1]) && /err=plex:truncated/.test(l[1])));

  const embyBadJson = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: () => resp('<html>502 gateway</html>', 200),
  });
  assert.equal(await embyBadJson.hooks.should_download(payload()), true);
  assert.equal(embyBadJson.counters().allowed_error, 1);
  assert.equal(embyBadJson.cacheStats().entries, 0);
  assert.equal(embyBadJson.stats().errors.emby_last_error, 'invalid_json');
  assert.ok(embyBadJson.logs.some((l) => l[0] === 'info' && /reason=lib_error/.test(l[1]) && /err=emby:invalid_json/.test(l[1])));
});

test('4.1 + 4A：失败日志带具体 err= 原因（合集区分为 batch_lib_error），且 flow_disabled 静默不刷 info 日志', async () => {
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: () => resp('', 502),
  });
  p.logs.length = 0;

  // flow_disabled（单集 & 合集）：放行、计 should_download_seen，但不打任何 info 日志
  assert.equal(await p.hooks.should_download(payload({ flow_id: 'unconfigured_flow' })), true);
  assert.equal(await p.hooks.should_download(payload({ flow_id: 'unconfigured_flow', media: { episode: 1, episode_end: 12 } })), true);
  assert.equal(p.counters().should_download_seen, 2);
  assert.equal(p.logs.filter((l) => l[0] === 'info').length, 0, 'flow_disabled emits zero info logs');

  // 单集 502：reason=lib_error err=emby:status_502
  assert.equal(await p.hooks.should_download(payload()), true);
  assert.ok(p.logs.some((l) => l[0] === 'info' && /reason=lib_error/.test(l[1]) && /err=emby:status_502/.test(l[1])));

  // 合集 502：reason=batch_lib_error err=emby:status_502（不再使用模糊的 batch_check_failed）
  p.logs.length = 0;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 12 } })), true);
  assert.ok(p.logs.some((l) => l[0] === 'info' && /reason=batch_lib_error/.test(l[1]) && /err=emby:status_502/.test(l[1])));
  assert.ok(!p.logs.some((l) => /batch_check_failed/.test(l[1])));
});

test('审核 #7：stats 落盘瞬时失败放回 dirtyStats 并按 15s 退避重试，新值不被旧值覆盖，持续失败 3 次后放弃不风暴', async () => {
  // 场景 A：emby_last_error 首次写失败 → 15s 退避后重试成功，不丢失错误记录
  let failOnce = true;
  const errWriteTimes = [];
  const p1 = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: () => resp('', 502),
    onConfigSet: (k) => {
      if (k === 'emby_last_error') {
        errWriteTimes.push(p1.now());
        if (failOnce) {
          failOnce = false;
          throw new Error('transient db glitch');
        }
      }
    },
  });
  assert.equal(await p1.hooks.should_download(payload()), true);
  await p1.runTimers();
  assert.equal(p1.cfg.emby_last_error, 'status=502', 'emby_last_error persisted on retry after transient failure');
  assert.equal(errWriteTimes.length, 2);
  assert.ok(errWriteTimes[1] - errWriteTimes[0] >= 15000, 'retry waits 15s backoff instead of 50ms');

  // 场景 B：持续失败最多重试 3 次（共 4 次尝试）后干净停止，不陷入死循环
  let failCount = 0;
  const p2 = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: () => resp('', 503),
    onConfigSet: (k) => {
      if (k === 'emby_last_error') {
        failCount++;
        throw new Error('db permanently down');
      }
    },
  });
  assert.equal(await p2.hooks.should_download(payload()), true);
  await p2.runTimers();
  assert.equal(failCount, 4, '1 initial attempt + 3 retries then stops cleanly');
  assert.equal(p2.pendingTimers(), 0);

  // 场景 C：写失败的在途期间产生了更新的值（如 status=502 写入失败时已有 status=504）→ 绝不拿旧值覆盖新值
  let statusToReturn = 502;
  let releaseFail = null;
  const p3 = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: () => resp('', statusToReturn),
  });
  const origSetAsync = p3.ctx.config.setAsync;
  let intercepted = false;
  p3.ctx.config.setAsync = (k, v) => {
    if (k === 'emby_last_error' && !intercepted) {
      intercepted = true;
      return new Promise((_, reject) => {
        releaseFail = () => reject(new Error('stale write failed'));
      });
    }
    return origSetAsync(k, v);
  };
  assert.equal(await p3.hooks.should_download(payload()), true);
  // 跑定时器直到 emby_last_error 发出在途写
  while (!releaseFail && p3.pendingTimers() > 0) {
    const t = p3.runNextTimer();
    for (let i = 0; i < 5 && !releaseFail; i++) await Promise.resolve();
    if (releaseFail) {
      // 在旧写尚未 reject 前触发新错误 status=504
      statusToReturn = 504;
      assert.equal(await p3.hooks.should_download(payload()), true);
      releaseFail();
      await t;
      break;
    }
    await t;
  }
  await p3.runTimers();
  assert.equal(p3.cfg.emby_last_error, 'status=504', 'newer emby_last_error must not be clobbered by failed older write');
});

// ─── 插件仓审核修复 #1、#2、#3、#4、#6、#10 回归测试 ─────────────────────────────

test('审核 #1：Emby/Plex 全部走请求头传密钥（URL 不含密钥），报错与历史 DB 残留均脱敏不泄露明文', async () => {
  const secretEmbyKey = 'emby-super-secret-key-998877';
  const secretPlexToken = 'plex-super-secret-token-665544';

  // 1) 正常查剧 + 查电影：Emby 走 X-Emby-Token，Plex 走 X-Plex-Token，URL 里绝不出现密钥或 api_key=/X-Plex-Token=
  const emby = multiEmbyLib({ 1429: { seasons: { 1: { 8: [SDR] } } } });
  const plex = multiPlexLib({ 1429: { seasons: { 1: { 8: [SDR] } } } });
  const p = load({
    config: Object.assign(
      flowCfg({ resolution: { op: '==' } }),
      { emby_api_key: secretEmbyKey, plex_enabled: '1', plex_url: 'http://plex.local', plex_token: secretPlexToken }
    ),
    httpGet: (url, headers) => {
      assert.ok(!url.includes(secretEmbyKey), 'Emby secret must never appear in URL: ' + url);
      assert.ok(!url.includes(secretPlexToken), 'Plex token must never appear in URL: ' + url);
      assert.ok(!/api_key=/i.test(url), 'api_key query param removed: ' + url);
      assert.ok(!/X-Plex-Token=/i.test(url), 'X-Plex-Token query param removed: ' + url);
      if (url.indexOf('emby.local') >= 0) {
        assert.equal(headers['X-Emby-Token'], secretEmbyKey);
        if (url.indexOf('IncludeItemTypes=Movie') >= 0) {
          return resp({ Items: [] });
        }
        return emby(url);
      }
      assert.equal(headers['X-Plex-Token'], secretPlexToken);
      if (url.indexOf('type=1') >= 0) return resp({ MediaContainer: { Metadata: [] } });
      return plex(url);
    },
  });
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '555', tmdb_type: 'movie', season: 0, episode: 0 } })), true);
  assert.ok(p.httpRequests.some((r) => r.url.includes('emby.local') && r.headers['X-Emby-Token'] === secretEmbyKey));
  assert.ok(p.httpRequests.some((r) => r.url.includes('plex.local') && r.headers['X-Plex-Token'] === secretPlexToken));

  // 2) 宿主抛出的错误里如果意外包含 URL query 密钥或明文密钥，rememberError 和 /stats、落盘 DB 均脱敏
  const pErr = load({
    config: Object.assign(
      flowCfg({ resolution: { op: '==' } }),
      {
        emby_api_key: secretEmbyKey,
        plex_enabled: '1',
        plex_url: 'http://plex.local',
        plex_token: secretPlexToken,
        // 模拟旧版 0.4.3 残留在 DB 中的明文泄露错误
        emby_last_error: 'http GET http://emby.local/emby/Items?api_key=' + secretEmbyKey + '&Limit=5: dial tcp timeout',
        plex_last_error: 'http GET http://plex.local/identity?X-Plex-Token=' + secretPlexToken + ': connection refused',
      }
    ),
    httpGet: (url) => {
      if (url.indexOf('emby.local') >= 0) {
        throw new Error('http GET http://emby.local/emby/Items?api_key=' + secretEmbyKey + ' header X-Emby-Token: ' + secretEmbyKey);
      }
      throw new Error('http GET http://plex.local/library/all?X-Plex-Token=' + secretPlexToken + ' raw ' + secretPlexToken);
    },
  });

  // 启动加载旧 DB 残留时即已脱敏，/stats 立刻不含明文密钥
  assert.ok(!pErr.stats().errors.emby_last_error.includes(secretEmbyKey));
  assert.ok(!pErr.stats().errors.plex_last_error.includes(secretPlexToken));
  assert.match(pErr.stats().errors.emby_last_error, /api_key=\*\*\*/);
  assert.match(pErr.stats().errors.plex_last_error, /X-Plex-Token=\*\*\*/);
  await pErr.runTimers();
  assert.ok(!pErr.cfg.emby_last_error.includes(secretEmbyKey), 'legacy DB error scrubbed on flush');
  assert.ok(!pErr.cfg.plex_last_error.includes(secretPlexToken), 'legacy DB plex error scrubbed on flush');

  // 新触发的异常同样被脱敏
  assert.equal(await pErr.hooks.should_download(payload()), true);
  assert.ok(!pErr.stats().errors.emby_last_error.includes(secretEmbyKey));
  assert.ok(!pErr.stats().errors.plex_last_error.includes(secretPlexToken));
  await pErr.runTimers();
  assert.ok(!pErr.cfg.emby_last_error.includes(secretEmbyKey));
  assert.ok(!pErr.cfg.plex_last_error.includes(secretPlexToken));
});

test('审核 #2：/test-emby 走 /emby/System/Info + X-Emby-Token、/test-plex 走 /library/sections + X-Plex-Token，错密钥返回 401 且不泄露敏感字段', async () => {
  const goodKey = 'good-emby-key-123456';
  const goodToken = 'good-plex-token-123456';
  let mode = 'ok';
  const p = load({
    config: Object.assign(
      flowCfg({ resolution: { op: '==' } }),
      { emby_api_key: goodKey, plex_enabled: '1', plex_url: 'http://plex.local', plex_token: goodToken }
    ),
    httpGet: (url, headers) => {
      if (url.indexOf('emby.local') >= 0) {
        assert.equal(url, 'http://emby.local/emby/System/Info');
        if (mode === 'neterr') throw new Error('dial tcp failed with ' + goodKey);
        if (mode === 'badjson') return resp('<html>login</html>', 200);
        if (headers['X-Emby-Token'] !== goodKey) return resp('', 401);
        return resp({ ServerName: 'HomeEmby', Version: '4.8.11.0', CachePath: '/secret/internal/path' }, 200);
      }
      if (url.indexOf('plex.local') >= 0) {
        assert.equal(url, 'http://plex.local/library/sections');
        if (mode === 'neterr') throw new Error('dial tcp failed with X-Plex-Token=' + goodToken);
        if (mode === 'badjson') return resp('<html>login</html>', 200);
        if (headers['X-Plex-Token'] !== goodToken) return resp('', 401);
        return resp({ MediaContainer: { size: 3, friendlyName: 'HomePlex', Directory: [{}, {}, {}] } }, 200);
      }
      return resp('', 404);
    },
  });

  // 正确密钥 → 200，返回精简元信息且不回传内部路径 body_preview
  const embyOk = await p.apis['/test-emby']({ method: 'POST', body: '', query: {} });
  assert.equal(embyOk.ok, true);
  assert.equal(embyOk.status, 200);
  assert.equal(embyOk.server_name, 'HomeEmby');
  assert.equal(embyOk.version, '4.8.11.0');
  assert.equal(embyOk.body_preview, undefined);
  assert.ok(!JSON.stringify(embyOk).includes('/secret/internal/path'));

  const plexOk = await p.apis['/test-plex']({ method: 'POST', body: '', query: {} });
  assert.equal(plexOk.ok, true);
  assert.equal(plexOk.status, 200);
  assert.equal(plexOk.sections, 3);
  assert.equal(plexOk.server_name, undefined);
  assert.equal(plexOk.body_preview, undefined);

  // 错密钥 → 401
  p.cfg.emby_api_key = 'wrong-emby-key';
  p.cfg.plex_token = 'wrong-plex-token';
  const emby401 = await p.apis['/test-emby']({ method: 'POST', body: '', query: {} });
  assert.equal(emby401.ok, false);
  assert.equal(emby401.status, 401);
  const plex401 = await p.apis['/test-plex']({ method: 'POST', body: '', query: {} });
  assert.equal(plex401.ok, false);
  assert.equal(plex401.status, 401);

  // 200 但返回 HTML 非 JSON → 判失败 invalid_json
  p.cfg.emby_api_key = goodKey;
  p.cfg.plex_token = goodToken;
  mode = 'badjson';
  const embyHtml = await p.apis['/test-emby']({ method: 'POST', body: '', query: {} });
  assert.equal(embyHtml.ok, false);
  assert.equal(embyHtml.error, 'invalid_json');
  const plexHtml = await p.apis['/test-plex']({ method: 'POST', body: '', query: {} });
  assert.equal(plexHtml.ok, false);
  assert.equal(plexHtml.error, 'invalid_json');

  // 网络异常时返回脱敏后的报错
  mode = 'neterr';
  const embyErr = await p.apis['/test-emby']({ method: 'POST', body: '', query: {} });
  assert.equal(embyErr.ok, false);
  assert.ok(!embyErr.error.includes(goodKey));
  const plexErr = await p.apis['/test-plex']({ method: 'POST', body: '', query: {} });
  assert.equal(plexErr.ok, false);
  assert.ok(!plexErr.error.includes(goodToken));
});

test('Emby 按季查询返回 400 不发整剧请求、不循环重试，且日志如实上报 err=emby:status_400', async () => {
  let fullSeriesFetches = 0;
  let singleSeasonFetches = 0;
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('IncludeItemTypes=Series') >= 0) {
        return resp({ Items: [{ Id: 'conan-id', ProviderIds: { Tmdb: '30983' } }] });
      }
      if (url.indexOf('IncludeItemTypes=Episode') >= 0 && url.indexOf('ParentIndexNumber=') >= 0) {
        singleSeasonFetches++;
        return resp('', 400);
      }
      if (url.indexOf('IncludeItemTypes=Episode') >= 0) {
        fullSeriesFetches++;
        return resp('{"Items":[', 200, { truncated: true });
      }
      return resp('', 404);
    },
  });

  // 默认直接按季查：Series(1) + 单季400(1) = 仅 2 次 HTTP（0 次 5MiB 整剧）
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 1, episode: 8 } })), true);
  assert.equal(p.httpCalls.length, 2, 'default per-season makes exactly 2 HTTP calls (0 full-series)');
  assert.equal(fullSeriesFetches, 0, 'never makes a full-series fetch');
  assert.equal(singleSeasonFetches, 1);
  assert.equal(p.cacheStats().series_id_entries, 0, 'failed cold fetch does not cache seriesID');
  assert.ok(p.logs.some((l) => l[0] === 'info' && /err=emby:status_400/.test(l[1])), 'true status_400 error surfaced');
});

test('Emby 按季查询走缓存 ID 遇 404 自愈一次（切新 ID 查单季；新 ID 仍 404 则立刻停止不循环）', async () => {
  let activeId = 'old-conan';
  let newIdSingle404 = false;
  let fullSeriesFetches = 0;
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('IncludeItemTypes=Series') >= 0) {
        return resp({ Items: [{ Id: activeId, ProviderIds: { Tmdb: '30983' } }] });
      }
      if (url.indexOf('IncludeItemTypes=Episode') >= 0 && url.indexOf('ParentIndexNumber=') >= 0) {
        if (url.indexOf('ParentId=' + activeId) < 0) return resp('', 404);
        if (newIdSingle404) return resp('', 404);
        const m = /ParentIndexNumber=(\d+)/.exec(url);
        const sn = Number(m[1]);
        return resp({
          Items: [{
            ParentIndexNumber: sn,
            IndexNumber: 8,
            MediaSources: [{ Container: 'mkv', MediaStreams: [{ Type: 'Video', Height: 1080, Width: 1920, Codec: 'hevc', BitDepth: 10, VideoRange: 'SDR' }] }],
          }],
        });
      }
      if (url.indexOf('IncludeItemTypes=Episode') >= 0) {
        fullSeriesFetches++;
        return resp('{"Items":[', 200, { truncated: true });
      }
      return resp('', 404);
    },
  });

  // 首次查 S1E8：直接按季查，缓存 old-conan + S1 缓存（0 次整剧请求）
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 1, episode: 8 } })), false);
  assert.equal(fullSeriesFetches, 0);

  // Emby 重建剧集为 new-conan，查未缓存的 S2E8：
  // old-conan 单季 404 → 清缓存重查 Series(new-conan) → new-conan 单季 200 = 仅 3 次 HTTP（0 次整剧）
  activeId = 'new-conan';
  const beforeHeal = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 2, episode: 8 } })), false);
  assert.equal(p.httpCalls.length - beforeHeal, 3, '404 self-heal: stale single(404) + Series + new single(200)');
  assert.equal(fullSeriesFetches, 0);

  // 查 S3E8 直接复用 new-conan（1 次单季 HTTP）
  const beforeS3 = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 3, episode: 8 } })), false);
  assert.equal(p.httpCalls.length - beforeS3, 1);

  // 再换一次 ID 且新 ID 的单季接口也返回 404 → 最多自愈 1 次后直接返回 status_404，绝不死循环
  activeId = 'broken-conan';
  newIdSingle404 = true;
  p.logs.length = 0;
  const beforeBroken = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload({ media: { tmdb_id: '30983', season: 4, episode: 8 } })), true);
  assert.equal(p.httpCalls.length - beforeBroken, 3, 'stops immediately after 1 heal retry even if new ID single-season returns 404');
  assert.equal(fullSeriesFetches, 0);
  assert.ok(p.logs.some((l) => l[0] === 'info' && /err=emby:status_404/.test(l[1])));
});

test('审核 #10：GET /check 直接按 Emby 单季接口（ParentIndexNumber=N）查询，返回准确结果且不污染缓存', async () => {
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    httpGet: (url) => {
      if (url.indexOf('IncludeItemTypes=Series') >= 0) {
        return resp({ Items: [{ Id: 'conan-id', ProviderIds: { Tmdb: '30983' } }] });
      }
      if (url.indexOf('IncludeItemTypes=Episode') >= 0 && url.indexOf('ParentIndexNumber=2') >= 0) {
        return resp({
          Items: [{
            ParentIndexNumber: 2,
            IndexNumber: 5,
            MediaSources: [{ Container: 'mkv', MediaStreams: [{ Type: 'Video', Height: 1080, Width: 1920, Codec: 'hevc', BitDepth: 10, VideoRange: 'SDR' }] }],
          }],
        });
      }
      if (url.indexOf('IncludeItemTypes=Episode') >= 0) {
        return resp('{"Items":[', 200, { truncated: true });
      }
      return resp('', 404);
    },
  });

  const r = await p.apis['/check']({
    method: 'GET',
    body: '',
    query: { tmdb_id: '30983', tmdb_type: 'tv', season: '2', episode: '5', flow_id: 'f1', resolution: '1080p' },
  });
  assert.equal(r.ok, true);
  assert.equal(r.hit, true);
  assert.equal(r.would_decision, 'veto');
  assert.equal(r.copies.length, 1);
  assert.equal(p.cacheStats().entries, 0, '/check must not write season cache');
  assert.equal(p.cacheStats().series_id_entries, 0, '/check must not write seriesIdCache');
});

test('审核 #4：DB 抖动期间调用 /stats、/flows、/check、/test-emby、/clear-cache 均不清空 flow 配置与内存缓存', async () => {
  let dbDown = false;
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    flows: [{ id: 'f1', name: 'Flow 1' }],
    httpGet: (url) => {
      if (url.indexOf('/emby/System/Info') >= 0) return resp({ ServerName: 'E', Version: '4.8' });
      return embyLib([SDR])(url);
    },
    onConfigList: () => { if (dbDown) throw new Error('pg connection reset'); },
    onConfigGet: () => { if (dbDown) throw new Error('pg connection reset'); },
  });

  // 正常预热缓存
  assert.equal(await p.hooks.should_download(payload()), false);
  assert.equal(p.cacheStats().entries, 1);

  // 模拟 PG 瞬时故障：DB 出错时同步 config.* 抛异常、异步 *Async reject
  dbDown = true;

  // 1) /stats 纯读内存，0 次 DB 读取
  const getsBeforeStats = p.configGets.length;
  const listsBeforeStats = p.configListCalls();
  const st = p.stats();
  assert.equal(p.configGets.length, getsBeforeStats, '/stats does 0 config.get');
  assert.equal(p.configListCalls(), listsBeforeStats, '/stats does 0 config.list');
  assert.equal(st.cache.entries, 1);
  assert.equal(st.config.emby_enabled, true);

  // 2) /flows、/check、/test-emby 均走异步安全重载，DB 故障时保留内存配置与缓存
  const flowsRes = await p.apis['/flows']({ method: 'GET', body: '', query: {} });
  assert.equal(flowsRes.ok, true);
  assert.equal(flowsRes.flows[0].enabled, true, '/flows preserves enabled flow during DB outage');
  assert.equal(p.cacheStats().entries, 1, '/flows preserves memory cache during DB outage');

  const checkRes = await p.apis['/check']({
    method: 'POST',
    query: {},
    body: JSON.stringify({ flow_id: 'f1', mock_copies: [{ height: 1080 }], tags: { resolution: '1080p' } }),
  });
  assert.equal(checkRes.would_decision, 'veto', '/check preserves flow config during DB outage');

  const testRes = await p.apis['/test-emby']({ method: 'POST', body: '', query: {} });
  assert.equal(testRes.ok, true, '/test-emby still uses preserved emby_url/key during DB outage');

  // 3) should_download 仍正常命中内存缓存 0 HTTP 否决
  const httpBefore = p.httpCalls.length;
  assert.equal(await p.hooks.should_download(payload()), false, 'dedup still vetoes during DB outage');
  assert.equal(p.httpCalls.length, httpBefore, 'memory cache survived DB outage');

  // 4) /clear-cache 清缓存但同样不清空 flow 配置
  const clr = await p.apis['/clear-cache']({ method: 'POST', body: '', query: {} });
  assert.equal(clr.ok, true);
  assert.equal(p.cacheStats().entries, 0);
  assert.equal(await p.hooks.should_download(payload()), false, 'flow config still intact after /clear-cache during DB outage');
});

test('审核 #6 + 复审 #4：dry_run 模式下合集部分命中放行、计 dry_run_would_partial 且不累加 batch_partial_filtered，日志带 [dry_run->allow]', async () => {
  const p = load({
    config: Object.assign(flowCfg({ resolution: { op: '==' } }), { dry_run: '1' }),
    httpGet: embyLib({ 8: [SDR], 9: [SDR] }),
  });

  // 单集命中：放行，vetoed === dry_run_would_veto === 1
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 8 } })), true);
  assert.equal(p.counters().vetoed, 1);
  assert.equal(p.counters().dry_run_would_veto, 1);
  assert.equal(p.counters().dry_run_would_partial, 0);

  // 合集部分命中（库有 8,9，请求 8-10）：演练模式返回 true（不返回 bitmap），计 dry_run_would_partial、不累加 batch_partial_filtered
  p.logs.length = 0;
  const r = await p.hooks.should_download(payload({ media: { episode: 8, episode_end: 10 } }));
  assert.equal(r, true, 'dry_run must return true instead of have_bitmap');
  assert.equal(p.counters().batch_partial_filtered, 0, 'dry_run must not inflate batch_partial_filtered');
  assert.equal(p.counters().dry_run_would_partial, 1, 'dry_run counts partial batch hits in dry_run_would_partial');
  assert.equal(p.counters().vetoed, 1, 'vetoed unchanged so actualVeto = vetoed - dry_run_would_veto stays exact');
  assert.equal(p.counters().dry_run_would_veto, 1);
  assert.ok(p.logs.some((l) => l[0] === 'info' && /\[dry_run->allow\]/.test(l[1])));
});

test('复审新问题：并发调用 /flows 与 /test-emby 刷新配置时合并串行，先发请求必须等到最新一轮完成不返回旧配置', async () => {
  const p = load({
    config: flowCfg({ resolution: { op: '==' } }),
    flows: [{ id: 'f1', name: 'Flow 1' }],
    httpGet: (url) => {
      if (url.indexOf('/emby/System/Info') >= 0) return resp({ ServerName: 'E', Version: '4.8.11.0' });
      return embyLib([SDR])(url);
    },
  });

  // 拦住第一次 listAsync 制造并发窗口：/flows 先发起，中途 DB 改为 flow_f1_enabled=0 且 /test-emby 并发进来
  const origListAsync = p.ctx.config.listAsync;
  let releaseFirstList = null;
  let listCalls = 0;
  p.ctx.config.listAsync = () => {
    listCalls++;
    if (listCalls === 1) {
      return new Promise((resolve) => {
        releaseFirstList = () => resolve(origListAsync());
      });
    }
    return origListAsync();
  };

  p.cfg.flow_f1_enabled = '0';
  const flowsPromise = p.apis['/flows']({ method: 'GET', body: '', query: {} });
  for (let i = 0; i < 10 && !releaseFirstList; i++) await Promise.resolve();
  assert.equal(typeof releaseFirstList, 'function');

  // 在 /flows 的第一轮重载尚未结束时，/test-emby 并发触发配置刷新
  const testPromise = p.apis['/test-emby']({ method: 'POST', body: '', query: {} });
  await Promise.resolve();
  releaseFirstList();

  const [flowsRes, testRes] = await Promise.all([flowsPromise, testPromise]);
  assert.equal(testRes.ok, true);
  assert.equal(flowsRes.ok, true);
  assert.equal(flowsRes.flows[0].enabled, false, '/flows must wait for latest coalesced reload instead of returning stale enabled=true');
  assert.equal(listCalls, 2, 'coalesced reload ran round 1 + follow-up round 2');
});

test('复审 #5：启动瞬间 DB 抖动暂停计数落盘且暴露 stats_loaded=false，5s 快速重试与 30s 兜底均正确合并历史基准不覆写旧计数', async () => {
  const legacySecret = 'emby-startup-secret-key-778899';
  const makeCfg = () => Object.assign(
    flowCfg({ resolution: { op: '==' } }),
    {
      emby_api_key: legacySecret,
      vetoed: '500',
      should_download_seen: '1000',
      emby_last_error: 'http GET http://emby.local/emby/Items?api_key=' + legacySecret + ': timeout',
    }
  );

  // 场景 A：启动抖动但在 5s 内恢复 → 5s 快速重试自动拉回配置与历史统计（不等满 30s）
  let dbDownA = true;
  const pA = load({
    config: makeCfg(),
    httpGet: embyLib([SDR]),
    onConfigList: () => { if (dbDownA) throw new Error('pg startup blip'); },
    onConfigGet: () => { if (dbDownA) throw new Error('pg startup blip'); },
  });
  assert.equal(pA.stats().stats_loaded, false, 'stats_loaded=false while startup stats failed');
  assert.equal(pA.cfg.vetoed, '500');
  dbDownA = false;
  await pA.runTimers(); // 触发 5s 快速重试 + 落盘脱敏
  assert.equal(pA.stats().stats_loaded, true, '5s fast startup retry recovers stats_loaded');
  assert.equal(pA.counters().vetoed, 500);
  assert.equal(await pA.hooks.should_download(payload()), false, '5s fast startup retry also recovered flow config');
  await pA.runTimers();
  assert.equal(pA.cfg.vetoed, '501');

  // 场景 B：5s 快速重试时 DB 仍故障 → 绝不拿启动后增量 "1" 覆写库里 "500"；30s 定时兜底恢复后合并 500+1=501
  let configDown = true;
  let statsDown = true;
  const pB = load({
    config: makeCfg(),
    httpGet: embyLib([SDR]),
    onConfigList: () => { if (configDown) throw new Error('pg startup blip'); },
    onConfigGet: (k) => {
      if (configDown) throw new Error('pg startup blip');
      if (statsDown && (k === 'vetoed' || k === 'should_download_seen' || k === 'emby_last_error')) {
        throw new Error('pg stats blip');
      }
    },
  });
  assert.equal(pB.stats().stats_loaded, false);
  // 配置恢复但统计读取仍失败：跑完 5s 重试 + 触发 1 次去重拦截 → stats_loaded 仍为 false，DB 里的 500 完好
  configDown = false;
  await pB.runTimers();
  assert.equal(pB.stats().stats_loaded, false);
  assert.equal(await pB.hooks.should_download(payload()), false);
  assert.equal(pB.counters().vetoed, 1, 'in-memory /stats reflects session delta before baseline loads');
  await pB.runTimers();
  assert.equal(pB.cfg.vetoed, '500', 'unverified counter must never overwrite DB historical 500 with 1');
  assert.equal(pB.cfg.should_download_seen, '1000');

  // 统计 DB 恢复，30s 定时任务合并 500+1=501 并清洗历史泄露错误
  statsDown = false;
  await pB.runIntervals();
  await pB.runTimers();
  assert.equal(pB.stats().stats_loaded, true);
  assert.equal(pB.counters().vetoed, 501);
  assert.equal(pB.counters().should_download_seen, 1001);
  assert.equal(pB.cfg.vetoed, '501', 'merged 500+1=501 persisted to DB');
  assert.equal(pB.cfg.should_download_seen, '1001', 'merged 1000+1=1001 persisted to DB');
  assert.ok(!pB.cfg.emby_last_error.includes(legacySecret), 'legacy secret in emby_last_error scrubbed on retry load');
  assert.match(pB.stats().errors.emby_last_error, /api_key=\*\*\*/);
});

// ─── 正则编译缓存（避免每次匹配重复 new RegExp） ─────────────────────────────────

test('dimMatch regex 编译缓存：同一 pattern 跨集/跨副本只编译 1 次，原型键与非法正则安全且缓存有上限', async () => {
  const p = load({
    config: flowCfg({ video_encode: { op: 'regex', pattern: 'hevc|h265' } }),
    httpGet: embyLib({ 1: [SDR, HDR10], 2: [SDR, HDR10], 3: [SDR, HDR10] }),
  });

  // 替换沙箱里的 RegExp 构造函数以统计真实编译次数
  const NativeRegExp = RegExp;
  const compiled = [];
  p.ctx.RegExp = function SpyRegExp(pat, flags) {
    compiled.push([pat, flags]);
    return new NativeRegExp(pat, flags);
  };
  p.ctx.RegExp.prototype = NativeRegExp.prototype;

  // 连续查 3 集（每集 2 副本）+ 合集 1-3：同一 pattern 应只编译 1 次
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1 } })), false);
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 2 } })), false);
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 3 } })), false);
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1, episode_end: 3 } })), false);
  assert.equal(compiled.filter((x) => x[0] === 'hevc|h265').length, 1, 'regex compiled only once across all matches');

  // 原型同名 pattern（toString / __proto__）不撞 Object.prototype
  const protoRes = await p.apis['/check']({
    method: 'POST',
    body: JSON.stringify({
      mock_copies: [{ video_codec: 'toString' }],
      tags: { video_encode: 'toString' },
      dims: { video_encode: { op: 'regex', pattern: 'toString' } },
    }),
    query: {},
  });
  assert.equal(protoRes.would_decision, 'veto');

  // 非法正则不写入缓存、fail-open 放行并打 warn
  const badRes = await p.apis['/check']({
    method: 'POST',
    body: JSON.stringify({
      mock_copies: [{ video_codec: 'hevc' }],
      tags: { video_encode: 'hevc' },
      dims: { video_encode: { op: 'regex', pattern: '[unclosed' } },
    }),
    query: {},
  });
  assert.equal(badRes.would_decision, 'allow');
  assert.ok(p.logs.some((l) => l[0] === 'warn' && /invalid regex/.test(l[1])));

  // 超过缓存上限（128）不会报错且触发清空重填，之后热点 pattern 仍可正常复用
  for (let i = 0; i < 140; i++) {
    const r = await p.apis['/check']({
      method: 'POST',
      body: JSON.stringify({
        mock_copies: [{ video_codec: 'codec' + i }],
        tags: { video_encode: 'codec' + i },
        dims: { video_encode: { op: 'regex', pattern: 'codec' + i } },
      }),
      query: {},
    });
    assert.equal(r.would_decision, 'veto');
  }
  const beforeReuse = compiled.length;
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 1 } })), false);
  assert.equal(compiled.length - beforeReuse, 1, 're-compiled once after cap eviction');
  assert.equal(await p.hooks.should_download(payload({ media: { episode: 2 } })), false);
  assert.equal(compiled.length - beforeReuse, 1, 'reused from cache again');
});
