// src/lib/analyze.js の RSI（calcRSI）のテスト
// 実行: npm run test:once（監視モードにせず、1回実行して終わる）
import { calcRSI, analyzeStock } from "./analyze";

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
