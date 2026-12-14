// api/_scan.js の runScanBatch（定時自動スキャン1バッチ）のテスト
// 実行: npm run test:once（監視モードにせず、1回実行して終わる）
// react-scripts のテストは src/ の下しか探さないため、api/_scan.js のテストもここに置く。
// Redis と株価の取得（api/stock.js）は差し替え、外部には一切アクセスしない。

import { runScanBatch, isInactiveSeries, INACTIVE_DAYS, UNIVERSE_KEY, UNIVERSE_BUILD_KEY, resultKey } from "../../api/_scan.js";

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

// api/stock.js が返す形（Yahoo の chart 形式）の15分足を n 本作る。
// 足の日付はすべて lastDate（省略時は DATE）。売買が止まった銘柄は、最後に売買があった日の足だけが返る
function payload(n, lastDate) {
  var close = [], date = [];
  for (var i = 0; i < n; i++) {
    close.push(500 + (i % 2 ? 3 : -3));
    date.push(lastDate || DATE);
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

// 保存された行を ticker → 行 の形で返す
function savedRows(date, slot) {
  var raw = mockStore[resultKey(date || DATE, slot || SLOT)];
  var byTicker = {};
  (raw ? JSON.parse(raw) : []).forEach(function (r) { byTicker[r.ticker] = r; });
  return byTicker;
}

describe("runScanBatch（売買が止まった銘柄）", function () {
  test("最後の足が何十日も前（売買停止など）の銘柄は「売買なしで対象外」に入れ、失敗にせず、結果にも保存しない", async function () {
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["1111.T", "7709.T"], source: "ranking" });
    mockPayloads["1111.T"] = payload(66);
    mockPayloads["7709.T"] = payload(66, "2026-09-30");

    var res = await runScanBatch({ date: DATE, slot: SLOT, offset: 0, limit: 5 });

    expect(res.error).toBeUndefined();
    expect(res.requested).toBe(2);
    expect(res.done).toBe(1);
    expect(res.failed).toEqual([]);
    expect(res.insufficient).toEqual([]);
    expect(res.inactive).toEqual(["7709.T"]);
    expect(Object.keys(savedRows())).toEqual(["1111.T"]);
    expect(savedRows()["1111.T"].stale).toBe(false);
  });

  test("境目：最後の足が13日前・14日前なら stale として保存し、14日を超えた15日前なら対象外にする", async function () {
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["2222.T", "2223.T", "3333.T"], source: "ranking" });
    mockPayloads["2222.T"] = payload(66, "2026-11-28"); // 13日前
    mockPayloads["2223.T"] = payload(66, "2026-11-27"); // 14日前
    mockPayloads["3333.T"] = payload(66, "2026-11-26"); // 15日前

    var res = await runScanBatch({ date: DATE, slot: SLOT, offset: 0, limit: 5 });

    expect(res.inactive).toEqual(["3333.T"]);
    expect(res.failed).toEqual([]);
    var rows = savedRows();
    expect(Object.keys(rows)).toEqual(["2222.T", "2223.T"]);
    expect(rows["2222.T"].stale).toBe(true);
    expect(rows["2223.T"].stale).toBe(true);
  });

  test("年末年始の休場（12/30 → 1/4）では対象外にせず、stale として保存する", async function () {
    var newYear = "2027-01-04";
    mockStore[UNIVERSE_BUILD_KEY] = newYear + ":" + SLOT;
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["4444.T"], source: "ranking" });
    mockPayloads["4444.T"] = payload(66, "2026-12-30");

    var res = await runScanBatch({ date: newYear, slot: SLOT, offset: 0, limit: 5 });

    expect(res.inactive).toEqual([]);
    expect(res.done).toBe(1);
    expect(savedRows(newYear)["4444.T"].stale).toBe(true);
  });

  test("1/4 が土曜の年の年末年始（2024-12-30 → 2025-01-06、7日あく）でも対象外にせず、stale として保存する", async function () {
    var newYear = "2025-01-06";
    mockStore[UNIVERSE_BUILD_KEY] = newYear + ":" + SLOT;
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["4445.T"], source: "ranking" });
    mockPayloads["4445.T"] = payload(66, "2024-12-30");

    var res = await runScanBatch({ date: newYear, slot: SLOT, offset: 0, limit: 5 });

    expect(res.inactive).toEqual([]);
    expect(res.done).toBe(1);
    expect(savedRows(newYear)["4445.T"].stale).toBe(true);
  });

  test("最後の足が前日（寄り遅れ・一時的な欠け）なら今までどおり stale として保存する", async function () {
    mockStore[UNIVERSE_KEY] = JSON.stringify({ tickers: ["5555.T"], source: "ranking" });
    mockPayloads["5555.T"] = payload(66, "2026-12-10");

    var res = await runScanBatch({ date: DATE, slot: SLOT, offset: 0, limit: 5 });

    expect(res.inactive).toEqual([]);
    expect(res.done).toBe(1);
    expect(savedRows()["5555.T"].stale).toBe(true);
  });
});

describe("isInactiveSeries（最後の足からの日数で売買なしを判定）", function () {
  test("基準の日数は14日", function () {
    expect(INACTIVE_DAYS).toBe(14);
  });
  test("14日前までは false、14日を超えた15日前からは true", function () {
    expect(isInactiveSeries("2026-12-11", "2026-12-11")).toBe(false);
    expect(isInactiveSeries("2026-11-28", "2026-12-11")).toBe(false); // 13日
    expect(isInactiveSeries("2026-11-27", "2026-12-11")).toBe(false); // 14日
    expect(isInactiveSeries("2026-11-26", "2026-12-11")).toBe(true);  // 15日
    expect(isInactiveSeries("2026-09-30", "2026-12-11")).toBe(true);  // 7709 の例
  });
  test("月またぎ・年またぎも暦日で数える", function () {
    expect(isInactiveSeries("2026-10-31", "2026-11-14")).toBe(false); // 14日
    expect(isInactiveSeries("2026-10-31", "2026-11-15")).toBe(true);  // 15日
    expect(isInactiveSeries("2026-12-20", "2027-01-03")).toBe(false); // 14日（年またぎ）
    expect(isInactiveSeries("2026-12-20", "2027-01-04")).toBe(true);  // 15日（年またぎ）
  });
  test("東証の長い休み（年末年始・改元の連休）では対象外にならない", function () {
    expect(isInactiveSeries("2026-12-30", "2027-01-04")).toBe(false); // 5日（ふつうの年末年始）
    expect(isInactiveSeries("2024-12-30", "2025-01-06")).toBe(false); // 7日（1/4 が土曜の年）
    expect(isInactiveSeries("2019-04-26", "2019-05-07")).toBe(false); // 11日（2019年の改元の連休）
  });
  test("日付が無い・読めないときは対象外にしない（false）", function () {
    expect(isInactiveSeries(null, "2026-12-11")).toBe(false);
    expect(isInactiveSeries("", "2026-12-11")).toBe(false);
    expect(isInactiveSeries(undefined, "2026-12-11")).toBe(false);
    expect(isInactiveSeries("abc", "2026-12-11")).toBe(false);
    expect(isInactiveSeries("2026-12-03", null)).toBe(false);
  });
  test("最後の足がスキャン日より後（時計のずれなど）なら false", function () {
    expect(isInactiveSeries("2026-12-20", "2026-12-11")).toBe(false);
  });
});
