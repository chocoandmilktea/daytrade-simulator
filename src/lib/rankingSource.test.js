// src/lib/rankingSource.js のテスト
// 実行: npm run test:once
import { chooseFallback, isDailyFresh, isPreOpenSlot, dailyCloseMs, DAILY_MAX_AGE_DAYS } from "./rankingSource.js";

describe("dailyCloseMs", function () {
  test("その日の 15:30（日本時間）", function () {
    expect(new Date(dailyCloseMs("2026-12-11")).toISOString()).toBe("2026-12-11T06:30:00.000Z");
  });
  test("日付の形でなければ NaN", function () {
    expect(dailyCloseMs("12/11")).toBeNaN();
    expect(dailyCloseMs(null)).toBeNaN();
  });
});

describe("chooseFallback（立花が取れないときの代わり）", function () {
  var close11 = Date.parse("2026-12-11T15:30:00+09:00");
  test("控えの方が新しければ控え", function () {
    expect(chooseFallback(close11 + 60000, "2026-12-11")).toBe("snapshot");
  });
  test("同じ時刻なら控え（立花を優先）", function () {
    expect(chooseFallback(close11, "2026-12-11")).toBe("snapshot");
  });
  test("日足の方が新しければ日足（10/23 の控えが残っていても 12/11 の日足を使う）", function () {
    expect(chooseFallback(Date.parse("2026-10-23T15:00:00+09:00"), "2026-12-11")).toBe("daily");
  });
  test("片方しか無ければそれを使う", function () {
    expect(chooseFallback(close11, null)).toBe("snapshot");
    expect(chooseFallback(null, "2026-12-11")).toBe("daily");
  });
  test("どちらも無ければ null", function () {
    expect(chooseFallback(null, null)).toBeNull();
    expect(chooseFallback(NaN, "壊れた日付")).toBeNull();
  });
});

describe("isDailyFresh（日足を銘柄リストに使ってよいか）", function () {
  test("前の営業日の日足は使う", function () {
    expect(isDailyFresh("2026-12-11", "2026-12-14")).toBe(true);
  });
  test("年末年始（12/30 の日足を 1/5 に使う）は使う", function () {
    expect(isDailyFresh("2026-12-30", "2027-01-05")).toBe(true);
  });
  test("ちょうど上限の日数までは使い、それより古ければ使わない", function () {
    expect(DAILY_MAX_AGE_DAYS).toBe(7);
    expect(isDailyFresh("2026-12-07", "2026-12-14")).toBe(true);
    expect(isDailyFresh("2026-12-06", "2026-12-14")).toBe(false);
  });
  test("スキャン日より後の日付は使わない", function () {
    expect(isDailyFresh("2026-12-15", "2026-12-14")).toBe(false);
  });
  test("日付が無い・壊れていれば使わない", function () {
    expect(isDailyFresh(null, "2026-12-14")).toBe(false);
    expect(isDailyFresh("2026-12-11", "")).toBe(false);
  });
});

describe("isPreOpenSlot（寄り前の枠か）", function () {
  test("8:50 と旧名 8:30 は寄り前", function () {
    expect(isPreOpenSlot("0850")).toBe(true);
    expect(isPreOpenSlot("0830")).toBe(true);
  });
  test("9:30 以降は寄り前ではない", function () {
    ["0930", "1100", "1300", "1500"].forEach(function (s) { expect(isPreOpenSlot(s)).toBe(false); });
  });
  test("形の違う値は寄り前とみなさない", function () {
    expect(isPreOpenSlot("")).toBe(false);
    expect(isPreOpenSlot("850")).toBe(false);
    expect(isPreOpenSlot(null)).toBe(false);
  });
});
