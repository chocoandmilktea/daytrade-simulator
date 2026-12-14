// api/_scan.js の runScanBatch（定時自動スキャン1バッチ）のテスト
// 実行: npm run test:once（監視モードにせず、1回実行して終わる）
// react-scripts のテストは src/ の下しか探さないため、api/_scan.js のテストもここに置く。
// Redis と株価の取得（api/stock.js）は差し替え、外部には一切アクセスしない。

import { runScanBatch, UNIVERSE_KEY, UNIVERSE_BUILD_KEY, resultKey } from "../../api/_scan.js";

// jest.mock の中から参照できるのは mock で始まる変数だけ
var mockStore = {};
var mockPayloads = {};

jest.mock("@upstash/redis", function () {
  return {
    Redis: {
      fromEnv: function () {
        return {
          get: async function (key) { return mockStore[key] === undefined ? null : mockStore[key]; },
          set: async function (key, value) { mockStore[key] = value; return "OK"; },
          expire: async function () { return 1; },
        };
      },
    },
  };
});

jest.mock("../../api/stock.js", function () {
  return {
    fetchStockPayload: async function (ticker) {
      var p = mockPayloads[ticker];
      if (!p) throw new Error("fetch failed (test)");
      return p;
    },
    fetchTachibanaQuotes: async function () { throw new Error("no tachibana (test)"); },
  };
});

var DATE = "2026-12-11";
var SLOT = "1100";

// api/stock.js が返す形（Yahoo の chart 形式）の15分足を n 本作る。最後の日付は DATE
function payload(n) {
  var close = [], date = [];
  for (var i = 0; i < n; i++) {
    close.push(500 + (i % 2 ? 3 : -3));
    date.push(DATE);
  }
  return {
    chart: {
      result: [{
        meta: { regularMarketPrice: close[n - 1], chartPreviousClose: 500 },
        indicators: {
          quote: [{
            close: close,
            high: close.map(function (v) { return v + 1; }),
            low: close.map(function (v) { return v - 1; }),
            open: close.slice(),
            volume: close.map(function () { return 1000; }),
            date: date,
          }],
        },
      }],
    },
  };
}

beforeEach(function () {
  mockStore = {};
  mockPayloads = {};
  // 組み立て済みマークを今回のスロットにしておき、銘柄リストの組み立てを走らせない
  mockStore[UNIVERSE_BUILD_KEY] = DATE + ":" + SLOT;
});

describe("runScanBatch（足が15本未満の銘柄）", function () {
  test("15本未満の銘柄は「失敗」にせず「データ不足で対象外」に入れ、結果には保存しない", async function () {
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["1111.T", "2222.T", "3333.T"], source: "ranking" });
    mockPayloads["1111.T"] = payload(66); // ふつうの銘柄（3日分）
    mockPayloads["2222.T"] = payload(14); // 上場初日の早い枠など（15本未満）
    // 3333.T は取得に失敗する銘柄（mockPayloads に入れない）

    var res = await runScanBatch({ date: DATE, slot: SLOT, offset: 0, limit: 5 });

    expect(res.error).toBeUndefined();
    expect(res.requested).toBe(3);
    expect(res.done).toBe(1);
    expect(res.failed).toEqual(["3333.T"]);
    expect(res.insufficient).toEqual(["2222.T"]);

    var saved = JSON.parse(mockStore[resultKey(DATE, SLOT)]);
    expect(saved.map(function (r) { return r.ticker; })).toEqual(["1111.T"]);
  });

  test("15本ちょうどの銘柄は対象外にせず、スコアを計算して保存する", async function () {
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["2222.T"], source: "ranking" });
    mockPayloads["2222.T"] = payload(15);

    var res = await runScanBatch({ date: DATE, slot: SLOT, offset: 0, limit: 5 });

    expect(res.done).toBe(1);
    expect(res.failed).toEqual([]);
    expect(res.insufficient).toEqual([]);
    var saved = JSON.parse(mockStore[resultKey(DATE, SLOT)]);
    expect(saved.map(function (r) { return r.ticker; })).toEqual(["2222.T"]);
  });
});
