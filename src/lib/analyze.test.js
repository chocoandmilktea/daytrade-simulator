// src/lib/analyze.js の RSI（calcRSI）のテスト
// 実行: npm run test:once（監視モードにせず、1回実行して終わる）
import { calcRSI, calcBoll, analyzeStock, MIN_SCORE_BARS, hasEnoughBarsForScore } from "./analyze";

// 同じ値を n 本並べた系列
function flat(n, v) {
  var out = [];
  for (var i = 0; i < n; i++) out.push(v);
  return out;
}
// start から step ずつ変わる系列
function linear(n, start, step) {
  var out = [];
  for (var i = 0; i < n; i++) out.push(start + step * i);
  return out;
}

describe("calcRSI", function () {
  test("値動きがまったく無いときは 50（中立）になる", function () {
    var out = calcRSI(flat(30, 100));
    expect(out[14]).toBe(50);
    expect(out[29]).toBe(50);
  });

  test("下がり続ける系列は 0 に近く、上がり続ける系列は 100 に近いまま", function () {
    var down = calcRSI(linear(30, 200, -1));
    var up = calcRSI(linear(30, 100, 1));
    expect(down[29]).toBeLessThan(1);
    expect(down[29]).toBeGreaterThanOrEqual(0);
    expect(up[29]).toBeGreaterThan(99);
    expect(up[29]).toBeLessThanOrEqual(100);
  });

  test("+1 と -1 を交互に繰り返すと、上げ幅と下げ幅の平均が等しいので 50 になる", function () {
    // 15本（14回の値動き）で +1 が7回・-1 が7回
    var arr = [100];
    for (var i = 1; i < 15; i++) arr.push(arr[i - 1] + (i % 2 === 1 ? 1 : -1));
    var out = calcRSI(arr);
    expect(out[14]).toBeCloseTo(50, 10);
  });

  test("先頭が横ばいでも、その後に1回上げたら 100 に近いまま（横ばいが続いても 0 や 50 に戻らない）", function () {
    var arr = flat(15, 100).concat([101]).concat(flat(20, 101));
    var out = calcRSI(arr);
    expect(out[14]).toBe(50);
    expect(out[15]).toBeGreaterThan(99);
    expect(out[arr.length - 1]).toBeGreaterThan(99);
  });

  test("戻り値は入力と同じ長さで、先頭14個は null、15本目から数値", function () {
    var arr = linear(15, 100, 1);
    var out = calcRSI(arr);
    expect(out.length).toBe(15);
    for (var i = 0; i < 14; i++) expect(out[i]).toBeNull();
    expect(typeof out[14]).toBe("number");
    expect(Number.isNaN(out[14])).toBe(false);
  });

  // 15本に満たないとき（上場初日の早い枠など）。以前は入力より長い15個の配列を返し、
  // 15番目に見かけ上の値（横ばい・下げだけなら 0、一度でも上げがあればほぼ100）が入っていた
  test("15本に満たないときは、入力と同じ長さの null だけの配列を返す", function () {
    [0, 1, 2, 14].forEach(function (len) {
      [flat(len, 100), linear(len, 200, -1), linear(len, 100, 1)].forEach(function (arr) {
        var out = calcRSI(arr);
        expect(out.length).toBe(len);
        out.forEach(function (v) { expect(v).toBeNull(); });
      });
    });
  });
});

describe("足の本数が足りない銘柄（RSI が計算できない15本未満）", function () {
  function priceData(n) {
    var closes = linear(n, 500, 1);
    var dates = [];
    for (var i = 0; i < n; i++) dates.push("2026-12-11");
    return {
      closes: closes, highs: closes.slice(), lows: closes.slice(), opens: closes.slice(),
      volumes: flat(n, 1000), dates: dates,
      currentPrice: closes[n - 1], previousClose: 500, real: true,
    };
  }

  test("必要な本数は15本（RSI の14回分の値動き）", function () {
    expect(MIN_SCORE_BARS).toBe(15);
  });

  test("hasEnoughBarsForScore は15本未満で false、15本以上で true", function () {
    expect(hasEnoughBarsForScore(priceData(1))).toBe(false);
    expect(hasEnoughBarsForScore(priceData(14))).toBe(false);
    expect(hasEnoughBarsForScore(priceData(15))).toBe(true);
    expect(hasEnoughBarsForScore(null)).toBe(false);
    expect(hasEnoughBarsForScore({})).toBe(false);
  });

  test("analyzeStock は15本未満だと「データ不足」とわかる例外を投げる（toFixed の TypeError ではない）", function () {
    expect(function () {
      analyzeStock({ ticker: "9999.T", name: "テスト", market: "JP" }, priceData(14), null, {});
    }).toThrow(/データ不足/);
  });

  test("analyzeStock は15本ちょうどなら計算でき、RSI の欄が出る", function () {
    var s = analyzeStock({ ticker: "9999.T", name: "テスト", market: "JP" }, priceData(15), null, {});
    var rsi = s.signals.find(function (x) { return x.label.indexOf("RSI") === 0; });
    expect(rsi).toBeTruthy();
  });
});

describe("analyzeStock（値動きがまったく無い銘柄）", function () {
  // 3日分の15分足（1日22本）。終値・高値・安値・始値がすべて同じ
  function flatPriceData() {
    var days = ["2026-12-09", "2026-12-10", "2026-12-11"];
    var dates = [];
    days.forEach(function (d) {
      for (var i = 0; i < 22; i++) dates.push(d);
    });
    var n = dates.length;
    return {
      closes: flat(n, 500), highs: flat(n, 500), lows: flat(n, 500), opens: flat(n, 500),
      volumes: flat(n, 1000), dates: dates,
      currentPrice: 500, previousClose: 500, real: true,
    };
  }

  test("RSI は「中立」で、売られすぎの重複ボーナス（2指標一致）が付かない", function () {
    var s = analyzeStock({ ticker: "9999.T", name: "テスト", market: "JP" }, flatPriceData(), null, {});
    var rsi = s.signals.find(function (x) { return x.label.indexOf("RSI") === 0; });
    expect(rsi.label).toBe("RSI(50.0)");
    expect(rsi.val).toBe("中立");
    expect(s.save.sigKeys).toContain("RSI#0");
    expect(s.overlapLabels).not.toContain("2指標一致");
  });
});

describe("analyzeStock（BB のバンド幅が0）", function () {
  // 3日分の15分足（1日22本・計66本）。高値・安値・始値は終値と同じにする
  function priceData(closes, currentPrice) {
    var days = ["2026-12-09", "2026-12-10", "2026-12-11"];
    var dates = [];
    days.forEach(function (d) {
      for (var i = 0; i < 22; i++) dates.push(d);
    });
    return {
      closes: closes, highs: closes.slice(), lows: closes.slice(), opens: closes.slice(),
      volumes: flat(closes.length, 1000), dates: dates,
      currentPrice: currentPrice, previousClose: closes[0], real: true,
    };
  }
  // base を中心に ±amp で上下を繰り返す n 本
  function zigzag(n, base, amp) {
    var out = [];
    for (var i = 0; i < n; i++) out.push(base + (i % 2 ? amp : -amp));
    return out;
  }
  function run(closes, currentPrice) {
    return analyzeStock({ ticker: "9999.T", name: "テスト", market: "JP" }, priceData(closes, currentPrice), null, {});
  }
  function bbSignal(s) { return s.signals.find(function (x) { return x.label === "BB"; }); }
  function bbSqueeze(s) { return s.signals.find(function (x) { return x.label === "BB収束"; }); }
  function bbPoints(s) { return s.breakdown.find(function (b) { return b.label === "BB"; }).delta; }

  test("3日分ずっと横ばい: BB・BB収束とも「値動きなし」で加点0、NaN を表示しない", function () {
    var s = run(flat(66, 500), 500);
    expect(bbSignal(s).val).toBe("値動きなし");
    expect(bbSqueeze(s).val).toBe("値動きなし");
    expect(s.save.sigKeys).toContain("BB#0");
    expect(s.save.sigKeys).toContain("BB収束#0");
    expect(bbPoints(s)).toBe(0);
    s.signals.forEach(function (x) {
      expect(x.label + x.val).not.toMatch(/NaN/);
    });
  });

  test("動いた後に直近20本だけ横ばい: 「下限→反発」「強収束」が付かず加点0", function () {
    var s = run(zigzag(46, 500, 3).concat(flat(20, 500)), 500);
    expect(bbSignal(s).val).toBe("値動きなし");
    expect(bbSqueeze(s).val).toBe("値動きなし");
    expect(bbPoints(s)).toBe(0);
  });

  test("横ばいで現在値だけ上: 「下限付近」にならず加点0", function () {
    var s = run(zigzag(46, 500, 3).concat(flat(20, 500)), 501);
    expect(bbSignal(s).val).toBe("値動きなし");
    expect(bbPoints(s)).toBe(0);
  });

  test("小数の価格で横ばい: 計算の誤差でバンド幅がわずかに残っても「値動きなし」", function () {
    var closes = zigzag(46, 523.4, 3).concat(flat(20, 523.4));
    // 前提の確認：この系列では計算の誤差でバンド幅が0にならない（完全一致の判定では拾えない）
    var band = calcBoll(closes)[65];
    expect(band.upper - band.lower).toBeGreaterThan(0);
    var s = run(closes, 523.4);
    expect(bbSignal(s).val).toBe("値動きなし");
    expect(bbSqueeze(s).val).toBe("値動きなし");
    expect(bbPoints(s)).toBe(0);
  });

  test("値動きなしの BB は売られすぎの重複ボーナスに数えない", function () {
    // 下げ続けた後に横ばい。RSI は売られすぎのまま残る
    var down = linear(46, 600, -2);
    var s = run(down.concat(flat(20, down[45])), down[45]);
    var rsi = s.signals.find(function (x) { return x.label.indexOf("RSI") === 0; });
    expect(rsi.val).toBe("売られすぎ");
    expect(bbSignal(s).val).toBe("値動きなし");
    expect(s.overlapLabels).not.toContain("2指標一致");
    expect(s.breakdown.find(function (b) { return b.label === "重複ボーナス"; }).delta).toBe(0);
  });

  test("値動きなしのとき、初動スコアの BB収束 は「─」・0点（NaN% にならない）", function () {
    var pd = priceData(flat(66, 500), 500);
    pd.topixChange = 0; // 対TOPIX相対（ctx.rel）を数値にして、初動スコアを計算させる
    var hist = ["2026-12-04", "2026-12-07", "2026-12-08"].map(function (d) {
      return { d: d, s: 0, p: 500, sig: [], ctx: { rel: 0.1 } };
    });
    var s = analyzeStock({ ticker: "9999.T", name: "テスト", market: "JP" }, pd, null, { scoreHist: hist });
    expect(s.momentum).not.toBeNull();
    var part = s.momentum.parts.find(function (x) { return x.label === "BB収束"; });
    expect(part.val).toBe("─");
    expect(part.delta).toBe(0);
  });

  // 以下は変更前のコードで求めた値と同じになることを確かめる（普通の銘柄の点数を変えないため）
  test("普通に動いている系列は今までどおり（バンド内 +3・平常(98%)・合計10点）", function () {
    var closes = [];
    for (var i = 0; i < 66; i++) closes.push(500 + ((i * 7) % 11) - 5);
    var s = run(closes, closes[65]);
    expect(bbSignal(s).val).toBe("バンド内");
    expect(bbSqueeze(s).val).toBe("平常(98%)");
    expect(bbPoints(s)).toBe(3);
    expect(s.save.score).toBe(10);
  });

  test("値動きは小さいが動いている系列は今までどおり（5万円台で最後に0.1円だけ動く）", function () {
    var closes = zigzag(46, 50000, 300).concat(flat(19, 50000)).concat([50000.1]);
    var s = run(closes, 50000.1);
    expect(bbSignal(s).val).toBe("上限→過熱");
    expect(bbSqueeze(s).val).toBe("強収束(0%)");
    expect(bbPoints(s)).toBe(1);
  });

  test("値動きは小さいが動いている系列は今までどおり（500円台で最後に1円だけ動く）", function () {
    var closes = zigzag(46, 500, 3).concat(flat(19, 500)).concat([501]);
    var s = run(closes, 501);
    expect(bbSignal(s).val).toBe("上限→過熱");
    expect(bbSqueeze(s).val).toBe("強収束(9%)");
    expect(bbPoints(s)).toBe(1);
    expect(s.save.score).toBe(22);
  });
});
