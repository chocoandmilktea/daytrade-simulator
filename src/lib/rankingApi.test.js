// api/ranking.js（元データの選び方）と api/sync.js（日足の受け口・自動スキャンの業種の同期）のテスト
// 実行: npm run test:once
// Redis と外部への通信は差し替え、外部には一切アクセスしない。

import rankingHandler, { fetchRankingRows, fetchNameMap } from "../../api/ranking.js";
import syncHandler from "../../api/sync.js";

// jest.mock の中から参照できるのは mock で始まる変数だけ
var mockStore = {};
var mockEx = {};

jest.mock("@upstash/redis", function () {
  // api/ の各ファイルが読み込み時に見る環境変数。ここが最初に動く
  process.env.TACHIBANA_RELAY_SECRET = "himitsu";
  process.env.TACHIBANA_RANKING_API = "https://tachibana.test/ranking-data";
  return {
    Redis: {
      fromEnv: function () {
        return {
          get: async function (key) { return mockStore[key] === undefined ? null : mockStore[key]; },
          set: async function (key, value, opt) { mockStore[key] = value; mockEx[key] = opt && opt.ex; return "OK"; },
          expire: async function () { return 1; },
        };
      },
    },
  };
});

// テスト環境（jsdom）の AbortSignal には timeout が無いため補う
var timeouts = [];
var realTimeout = AbortSignal.timeout, realFetch = global.fetch;

var SNAP = "snapshot:ranking-data";
function row(code, volume) { return { code: code, name: "会社" + code, sector: "化学", price: 110, prevClose: 100, volume: volume }; }
function snapshot(savedAt, rows) { return JSON.stringify({ data: rows, savedAt: Date.parse(savedAt) }); }
function daily(date) { return JSON.stringify({ date: date, rows: [row("7000", 10)] }); }

var tachibana; // 立花の応答の行。null なら 503
var urls;
beforeEach(function () {
  mockStore = {}; mockEx = {}; urls = []; timeouts = []; tachibana = null;
  jest.spyOn(console, "log").mockImplementation(function () {});
  jest.spyOn(console, "warn").mockImplementation(function () {});
  AbortSignal.timeout = function (ms) { timeouts.push(ms); return undefined; };
  global.fetch = async function (url) {
    urls.push(String(url));
    if (String(url).indexOf("tachibana.test") >= 0) {
      return { ok: !!tachibana, status: tachibana ? 200 : 503, json: async function () { return { rows: tachibana }; } };
    }
    return { ok: true, status: 200, json: async function () { return { names: { "7000": "表の名前" } }; } };
  };
});
afterEach(function () {
  AbortSignal.timeout = realTimeout; global.fetch = realFetch;
  jest.restoreAllMocks();
});

// 応答の受け皿
function call(handler, req) {
  return new Promise(function (resolve, reject) {
    var res = {
      code: null, setHeader: function () {},
      status: function (c) { res.code = c; return res; },
      json: function (b) { resolve({ status: res.code, body: b }); return res; },
      end: function () { resolve({ status: res.code, body: null }); return res; },
    };
    Promise.resolve(handler(Object.assign({ headers: {}, query: {} }, req), res)).catch(reject);
  });
}

describe("fetchRankingRows（ランキングの元データの選び方）", function () {
  test("立花が取れれば立花を使い、控えにも残す", async function () {
    tachibana = [row("1111", 5)];
    mockStore["ranking:daily"] = daily("2026-12-15");
    expect(await fetchRankingRows()).toEqual({ rows: tachibana, source: "tachibana", dataDate: null });
    expect(JSON.parse(mockStore[SNAP]).data).toEqual(tachibana);
  });
  test("寄り前で出来高が全銘柄0のときは、控えを上書きしない", async function () {
    tachibana = [row("1111", 0), row("2222", 0)];
    mockStore[SNAP] = snapshot("2026-12-15T15:00:00+09:00", [row("3333", 5)]);
    expect((await fetchRankingRows()).source).toBe("tachibana");
    expect(JSON.parse(mockStore[SNAP]).data[0].code).toBe("3333");
  });
  test("立花が取れないときは、控えと日足の新しい方", async function () {
    mockStore["ranking:daily"] = daily("2026-12-15");
    mockStore[SNAP] = snapshot("2026-12-15T15:40:00+09:00", [row("3333", 5)]);
    expect(await fetchRankingRows()).toMatchObject({ source: "tachibana-snapshot", dataDate: "2026-12-15" });
    mockStore[SNAP] = snapshot("2026-12-15T11:00:00+09:00", [row("3333", 5)]);
    expect(await fetchRankingRows()).toMatchObject({ source: "yahoo-daily", dataDate: "2026-12-15" });
  });
  test("出来高が全銘柄0の控えは、日足より新しくても使わない", async function () {
    mockStore["ranking:daily"] = daily("2026-12-15");
    mockStore[SNAP] = snapshot("2026-12-16T08:45:00+09:00", [row("1111", 0), row("2222", 0)]);
    expect((await fetchRankingRows()).source).toBe("yahoo-daily");
  });
  test("立花が0件なら失敗として扱い、日足を使う", async function () {
    tachibana = [];
    mockStore["ranking:daily"] = daily("2026-12-15");
    expect((await fetchRankingRows()).source).toBe("yahoo-daily");
  });
  test("どれも無ければ例外", async function () {
    await expect(fetchRankingRows()).rejects.toThrow("ranking-data 503");
  });
  test("basis=daily は立花が動いていても日足だけ。日足が無ければ例外", async function () {
    tachibana = [row("1111", 5)];
    await expect(fetchRankingRows({ basis: "daily" })).rejects.toThrow("No daily ranking data");
    mockStore["ranking:daily"] = daily("2026-12-15");
    expect((await fetchRankingRows({ basis: "daily" })).source).toBe("yahoo-daily");
    expect(urls).toEqual([]);
  });
});

describe("/api/ranking（待ち時間と会社名）", function () {
  test("basis=daily は会社名の表も取りに行かず、行の会社名を使う", async function () {
    mockStore["ranking:daily"] = daily("2026-12-15");
    var r = await call(rankingHandler, { method: "GET", query: { market: "jp", basis: "daily" } });
    expect(r.body).toMatchObject({ source: "yahoo-daily", dataDate: "2026-12-15", stocks: [{ ticker: "7000.T", name: "会社7000" }] });
    expect(urls).toEqual([]);
  });
  test("待ち時間は、組み立ての持ち時間8秒より短い（会社名3秒・立花6秒）", async function () {
    mockStore["ranking:daily"] = daily("2026-12-15");
    var r = await call(rankingHandler, { method: "GET", query: { market: "jp" } });
    expect(r.body.stocks[0].name).toBe("表の名前");
    expect(timeouts.slice().sort()).toEqual([3000, 6000]);
  });
  test("会社名の表が取れなくても空で続ける", async function () {
    global.fetch = async function () { throw new Error("timeout"); };
    expect(await fetchNameMap({ headers: {} })).toEqual({});
  });
});

describe("sync.js の ranking-daily（日足の受け口）", function () {
  var NOW = Date.parse("2026-12-16T17:00:00+09:00");
  var rows = Array.from({ length: 1000 }, function (_, i) { return row(String(1000 + i), 1); });
  function post(body, secret) {
    return call(syncHandler, { method: "POST", query: { resource: "ranking-daily" }, headers: { "x-relay-secret": secret === undefined ? "himitsu" : secret }, body: body });
  }
  beforeEach(function () { jest.spyOn(Date, "now").mockReturnValue(NOW); });

  test("保存できる。期限は使ってよい古さ（7日）より長い", async function () {
    expect(await post({ date: "2026-12-16", rows: rows })).toMatchObject({ status: 200, body: { ok: true, rows: 1000 } });
    expect(mockEx["ranking:daily"]).toBe(8 * 24 * 60 * 60);
    var g = await call(syncHandler, { method: "GET", query: { resource: "ranking-daily" } });
    expect(g.body).toMatchObject({ date: "2026-12-16", count: 1000 });
    expect(g.body.rows).toBeUndefined();
  });
  test("合言葉が違えば 401", async function () {
    expect((await post({ date: "2026-12-16", rows: rows }, "chigau")).status).toBe(401);
  });
  test("先の日付・実在しない日付・行が少なすぎるときは 400", async function () {
    expect((await post({ date: "2026-12-17", rows: rows })).status).toBe(400);
    expect((await post({ date: "2026-02-30", rows: rows })).status).toBe(400);
    expect((await post({ date: "20261216", rows: rows })).status).toBe(400);
    expect((await post({ date: "2026-12-16", rows: rows.slice(1) })).status).toBe(400);
    expect(mockStore["ranking:daily"]).toBeUndefined();
  });
  test("保存済みより古ければ 409、大きすぎれば 413。同じ日は上書きできる", async function () {
    mockStore["ranking:daily"] = daily("2026-12-16");
    expect((await post({ date: "2026-12-15", rows: rows })).status).toBe(409);
    expect((await post({ date: "2026-12-16", rows: rows, pad: "x".repeat(900 * 1024) })).status).toBe(413);
    expect((await post({ date: "2026-12-16", rows: rows })).status).toBe(200);
  });
});

describe("sync.js の同期（自動スキャンの業種が消えないこと）", function () {
  function post(body) { return call(syncHandler, { method: "POST", query: { userId: "u" }, body: body }); }
  async function get() { return (await call(syncHandler, { method: "GET", query: { userId: "u" } })).body; }

  test("一度も設定していなければ null", async function () {
    expect((await get()).scanSectors).toBeNull();
    await post({ favs: [], lastSectors: ["化学"] });
    expect((await get()).scanSectors).toBeNull();
  });
  test("送られてこなければ今の値を残す。空の配列は「指定なし」として保存する", async function () {
    await post({ favs: [], scanSectors: ["化学"] });
    await post({ favs: ["1111.T"], lastSectors: ["機械"] }); // 別の端末・古い版のアプリ
    expect(await get()).toMatchObject({ scanSectors: ["化学"], lastSectors: ["機械"], favs: ["1111.T"] });
    await post({ favs: [], scanSectors: [] });
    expect(await get()).toMatchObject({ scanSectors: [], lastSectors: ["機械"] });
  });
});
