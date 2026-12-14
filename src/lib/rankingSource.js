// ランキングの元データ（立花／立花の控え／日足）の選び方と、日足の新しさの判定。
// api/ranking.js と api/_scan.js の両方が import する。外部通信はしない（テストは rankingSource.test.js）

// 日足のランキング用データ（daytrade-data の scripts/ranking-build.mjs が毎晩送る）の Redis キー
export var RANKING_DAILY_KEY = "ranking:daily";

// 日足をスキャンに使ってよい古さ（暦日）。年末年始（12/30 の日足を 1/5 に使う＝6日）を通すため7日。
// これより古い日足しか無いときは、銘柄リストを組み直さず前のリストを使う（定時実行が止まったままの日足で組まない）
export var DAILY_MAX_AGE_DAYS = 7;

var DAY_MS = 24 * 60 * 60 * 1000;

function ymdToMs(ymd) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
}

// 日足の値が確定する時刻（その日の 15:30 日本時間）のミリ秒
export function dailyCloseMs(ymd) {
  var t = ymdToMs(ymd);
  return isFinite(t) ? t + (15 * 60 + 30 - 9 * 60) * 60 * 1000 : NaN;
}

// 立花のランキングが取れなかったときに、立花の控えと日足のどちらを使うか。
// 新しい方を使う：控えは保存した時刻、日足はその日の 15:30 で比べる（同じなら控え＝立花を優先）。
// 戻り値: "snapshot" / "daily" / null（どちらも無い）
export function chooseFallback(snapshotSavedAt, dailyDate) {
  var hasSnap = typeof snapshotSavedAt === "number" && isFinite(snapshotSavedAt);
  var dailyMs = dailyCloseMs(dailyDate);
  var hasDaily = isFinite(dailyMs);
  if (hasSnap && hasDaily) return snapshotSavedAt >= dailyMs ? "snapshot" : "daily";
  if (hasSnap) return "snapshot";
  if (hasDaily) return "daily";
  return null;
}

// 日足の日付（dataDate）を、スキャン日（scanDate）の銘柄リストに使ってよいか。
// スキャン日より後の日付（時計のずれなど）と、DAILY_MAX_AGE_DAYS より古い日付は使わない
export function isDailyFresh(dataDate, scanDate) {
  var d = ymdToMs(dataDate), s = ymdToMs(scanDate);
  if (!isFinite(d) || !isFinite(s)) return false;
  var age = Math.round((s - d) / DAY_MS);
  return age >= 0 && age <= DAILY_MAX_AGE_DAYS;
}

// 寄り前の枠か（8:50、旧名 8:30）。寄り前は立花の出来高が全銘柄0で、ランキングが銘柄コード順になるため、
// この枠だけは立花が動いていても前日の日足でリストを組む
export function isPreOpenSlot(slot) {
  var n = Number(slot);
  return isFinite(n) && String(slot).length === 4 && n < 900;
}
