// api/_scan.js の buildUniverse（自動スキャンの銘柄リストの組み立て）のテスト
// 実行: npm run test:once
// Redis と /api/ranking・/api/sector への通信は差し替え、外部には一切アクセスしない。

import { buildUniverse, UNIVERSE_KEY } from "../../api/_scan.js";

// jest.mock の中から参照できるのは mock で始まる変数だけ
var mockStore = {};
var mockExpired = [];

jest.mock("@upstash/redis", function () {
  process.env.SCAN_SYNC_USER_ID = "u_test"; // _scan.js が読み込み時に見るため、ここで入れる
  return {
    Redis: {
      fromEnv: function () {
        return {
          get: async function (key) { return mockStore[key] === undefined ? null : mockStore[key]; },
          set: async function (key, value) { mockStore[key] = value; return "OK"; },
          expire: async function (key) { mockExpired.push(key); return 1; },
        };
      },
    },
  };
});

jest.mock("../../api/stock.js", function () {
  return { fetchStockPayload: async function () { throw new Error("unused"); }, fetchTachibanaQuotes: async function () { throw new Error("unused"); } };
});

var urls;
var responses; // { ranking: 応答, sector: 応答 }。無い方が呼ばれたら 500 にする
var realFetch = global.fetch;
// テスト環境（jsdom）の AbortSignal には timeout が無いため補う（通信は差し替えるので中身は使われない）
if (!AbortSignal.timeout) AbortSignal.timeout = function () { return undefined; };

function setSync(extra) {
  mockStore["user:u_test"] = Object.assign({ favs: ["9999.T"], personalTrades: [] }, extra);
}
function savedTickers() {
  return mockStore[UNIVERSE_KEY] ? JSON.parse(mockStore[UNIVERSE_KEY]).tickers : null;
}
function meta() { return JSON.parse(mockStore["scan:universe:meta"]); }

beforeEach(function () {
  mockStore = {};
  mockExpired = [];
  urls = [];
  responses = {};
  jest.spyOn(console, "log").mockImplementation(function () {});
  jest.spyOn(console, "warn").mockImplementation(function () {});
  global.fetch = async function (url) {
    urls.push(String(url));
    var body = responses[String(url).indexOf("/api/sector") >= 0 ? "sector" : "ranking"];
    return { ok: !!body, status: body ? 200 : 500, json: async function () { return body || { error: "x" }; } };
  };
});
afterEach(function () {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

describe("buildUniverse（自動スキャンの銘柄リスト）", function () {
  test("自動スキャンの業種が未設定なら全市場。手元の「前回の業種」は見ない", async function () {
    setSync({ lastSectors: ["精密機器"] });
    responses.ranking = { stocks: [{ ticker: "1111.T" }], source: "tachibana", dataDate: null };
    var r = await buildUniverse({ host: "h", date: "2026-12-16", slot: "0930" });
    expect(urls).toEqual([expect.stringMatching(/\/api\/ranking\?market=jp$/)]);
    expect(r.saved).toBe(true);
    expect(savedTickers()).toEqual(["1111.T", "9999.T"]);
  });

  test("自動スキャンの業種を選んでいれば、その業種で組む", async function () {
    setSync({ scanSectors: ["化学", "機械"] });
    responses.sector = { stocks: [{ ticker: "2222.T" }], source: "yahoo-daily", dataDate: "2026-12-15", sectorTotal: 300, wholeSector: false };
    await buildUniverse({ host: "h", date: "2026-12-16", slot: "0930" });
    expect(urls.length).toBe(1);
    expect(decodeURIComponent(urls[0])).toMatch(/\/api\/sector\?sectors=化学,機械$/);
    expect(savedTickers()).toEqual(["2222.T", "9999.T"]);
    expect(meta()).toMatchObject({ saved: true, dataSource: "yahoo-daily", dataDate: "2026-12-15", basis: null });
  });

  test("8:50 の枠は前日の日足だけで組む", async function () {
    setSync({});
    responses.ranking = { stocks: [{ ticker: "1111.T" }], source: "yahoo-daily", dataDate: "2026-12-15" };
    var r = await buildUniverse({ host: "h", date: "2026-12-16", slot: "0850" });
    expect(urls[0]).toMatch(/&basis=daily$/);
    expect(r.saved).toBe(true);
    expect(meta().basis).toBe("daily");
  });

  test("日足が古すぎるときは保存せず、前のリストの期限を延ばす", async function () {
    setSync({});
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["1234.T"], source: "ranking" });
    responses.ranking = { stocks: [{ ticker: "1111.T" }], source: "yahoo-daily", dataDate: "2026-12-01" };
    var r = await buildUniverse({ host: "h", date: "2026-12-16", slot: "0930" });
    expect(r).toMatchObject({ saved: false, reason: "stale" });
    expect(savedTickers()).toEqual(["1234.T"]);
    expect(mockExpired).toEqual([UNIVERSE_KEY]);
  });

  test("8:50 の枠でも、古い日足では組み直さない", async function () {
    setSync({});
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["1234.T"], source: "ranking" });
    responses.ranking = { stocks: [{ ticker: "1111.T" }], source: "yahoo-daily", dataDate: "2026-12-08" };
    expect(await buildUniverse({ host: "h", date: "2026-12-16", slot: "0850" })).toMatchObject({ saved: false, reason: "stale" });
    expect(savedTickers()).toEqual(["1234.T"]);
  });

  test("業種内の全銘柄が入っているときは記録に残す", async function () {
    setSync({ scanSectors: ["空運業"] });
    responses.sector = { stocks: [{ ticker: "2222.T" }], source: "yahoo-daily", dataDate: "2026-12-15", sectorTotal: 7, wholeSector: true };
    await buildUniverse({ host: "h", date: "2026-12-16", slot: "0930" });
    expect(meta().wholeSector).toBe(true);
  });

  test("業種で1件も取れなければ全市場で組む", async function () {
    setSync({ scanSectors: ["空運業"] });
    responses.sector = { stocks: [], source: "yahoo-daily", dataDate: "2026-12-15", sectorTotal: 0, wholeSector: true };
    responses.ranking = { stocks: [{ ticker: "1111.T" }], source: "yahoo-daily", dataDate: "2026-12-15" };
    await buildUniverse({ host: "h", date: "2026-12-16", slot: "0930" });
    expect(savedTickers()).toEqual(["1111.T", "9999.T"]);
    expect(meta()).toMatchObject({ source: "ranking(業種で取れなかったため代替)", wholeSector: false });
  });

  test("業種の取得が時間切れなら、全市場は試さず失敗にして前のリストの期限を延ばす", async function () {
    setSync({ scanSectors: ["化学"] });
    var t = Date.now(), spy = jest.spyOn(Date, "now").mockImplementation(function () { return t; });
    global.fetch = async function (url) { urls.push(String(url)); t += 8000; throw new Error("timeout"); };
    await expect(buildUniverse({ host: "h", date: "2026-12-16", slot: "0930" })).rejects.toThrow("時間切れ");
    spy.mockRestore();
    expect(urls.length).toBe(1);
    expect(mockExpired).toEqual([UNIVERSE_KEY]);
  });

  test("ランキングが取れないときは例外になり、前のリストが残る", async function () {
    setSync({});
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["1234.T"], source: "ranking" });
    await expect(buildUniverse({ host: "h", date: "2026-12-16", slot: "0850" })).rejects.toThrow("HTTP 500");
    expect(savedTickers()).toEqual(["1234.T"]);
    expect(mockExpired).toEqual([UNIVERSE_KEY]);
  });
});
