// api/ranking.js
// 日本株のハイブリッドランキング：出来高上位40 + 値上がり率上位20（出来高フィルター付き）
// データ取得元：立花証券API（tachibana-server の /ranking-data 経由）。取れないときは、立花の控え（Redis・3日）と
// 日足（daytrade-data の scripts/ranking-build.mjs が毎晩送る ranking:daily）の新しい方。
// ?basis=daily を付けると日足だけを使う（寄り前の 8:50 の枠。立花の出来高が全銘柄0のため）
//
// ※米国株ランキング（Yahoo Financeのスクリーナー）は、米国株を扱わなくなったため削除済み。
// 　VIX・日経平均・NYダウ等の市況指数は api/stock.js 側で取得しているため影響しない。

import { Redis } from "@upstash/redis";
import { withFallbackDetail } from "./_fallbackCache.js";
import { RANKING_DAILY_KEY, chooseFallback, hasTradedRows } from "../src/lib/rankingSource.js";

const redis = Redis.fromEnv();

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const result = await getJPRanking(req, { basis: req.query && req.query.basis });
    // source: 元データ（tachibana / tachibana-snapshot / yahoo-daily）、dataDate: 控え・日足の日付（立花の生の値なら null）
    return res.status(200).json({ market: "jp", stocks: result.stocks, source: result.source, dataDate: result.dataDate });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}

// ── 共通ユーティリティ ────────────────────────────────────────────────────────
// ※以下、sector.js から再利用するため export しています

// 出来高フィルター：過去平均の1.5倍以上かどうか（平均が取れない場合はtrue）
export function isVolumeAboveAvg(vol, avgVol) {
  if (!avgVol || avgVol <= 0) return true;
  return vol >= avgVol * 1.5;
}

// 重複除去マージ（出来高上位 + 値上がり率上位）
export function mergeHybrid(byVolume, byChange) {
  const seen = {};
  const out = [];
  byVolume.forEach(function(s) {
    if (!seen[s.ticker]) { seen[s.ticker] = true; out.push(s); }
  });
  byChange.forEach(function(s) {
    if (!seen[s.ticker]) { seen[s.ticker] = true; out.push(s); }
  });
  return out;
}

// ── 日本株 ───────────────────────────────────────────────────────────────────

const JP_NAMES_FALLBACK = {
  "7203":"トヨタ自動車","6758":"ソニーグループ","8306":"三菱UFJ",
  "9984":"ソフトバンクG","6861":"キーエンス","7974":"任天堂",
  "8035":"東京エレクトロン","9432":"NTT","4063":"信越化学","6367":"ダイキン工業",
  "9433":"KDDI","7267":"ホンダ","6501":"日立製作所","4519":"中外製薬",
  "3382":"セブン&アイ","8411":"みずほFG","6098":"リクルートHD",
  "4661":"オリエンタルランド","8316":"三井住友FG","6594":"日本電産",
  "4568":"第一三共","7751":"キヤノン","6702":"富士通","8058":"三菱商事",
  "8031":"三井物産","7011":"三菱重工","5108":"ブリヂストン","4452":"花王",
  "6857":"アドバンテスト","9101":"日本郵船",
};

// 会社名の表の待ち時間。行にも会社名（立花の銘柄マスタ・JPX の一覧）が入っていて、取れなくても表示は困らない。
// ここで長く待つと、自動スキャンの組み立ての持ち時間（_scan.js の BUILD_BUDGET_MS＝8秒）を使い切ってしまう
const NAMES_TIMEOUT_MS = 3000;

// sector.js から req.headers.host を使って内部fetchするため export。
// basis が "daily"（寄り前の枠）のときは、立花に左右されないよう取りに行かず、行の会社名を使う
export async function fetchNameMap(req, basis) {
  if (basis === "daily") return {};
  try {
    const host = req.headers.host || "daytrade-simulator.vercel.app";
    const protocol = host.includes("localhost") ? "http" : "https";
    const r = await fetch(`${protocol}://${host}/api/ipo`, {
      signal: AbortSignal.timeout(NAMES_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error("ipo api: " + r.status);
    const json = await r.json();
    return json?.names || {};
  } catch (e) {
    return {};
  }
}

// 対象営業日を判定（15:30の取引終了前や土日はひとつ前の営業日にフォールバック）
// ※立花証券のランキング用データは常に最新値を返すため、この戻り値自体は
// fetchDailyBarsWithFallback内部では使わなくなったが、sector.js側の互換のため関数は残す
export function getTargetBusinessDay() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const hhmm = jst.getUTCHours() * 60 + jst.getUTCMinutes();
  const MARKET_CLOSE = 15 * 60 + 30;

  let d = new Date(jst);
  if (hhmm < MARKET_CLOSE || d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() - 1);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
      d.setUTCDate(d.getUTCDate() - 1);
    }
  }
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// 変化率の算出：立花証券からは前日終値(PrevC)が取れるため、それを優先して使う
// （取れない場合の保険として、当日始値比でも算出できるようにしてある）
export function calcChangeRate(bar) {
  if (bar.PrevC && bar.PrevC > 0) {
    return (bar.C - bar.PrevC) / bar.PrevC;
  }
  const open = bar.O || 0;
  const close = bar.C || 0;
  return open > 0 ? (close - open) / open : 0;
}

// 会社名の優先順位：銘柄名API > 立花証券の銘柄マスタ名 > ハードコード一覧 > コードそのまま
export function mapJPBar(bar, names) {
  const code = String(bar.Code || "");
  const name = names[code] || bar.Name || JP_NAMES_FALLBACK[code] || code;
  return {
    ticker: code + ".T",
    name: name,
    market: "JP",
    tvSymbol: "TSE:" + code,
    volume: bar.Vo || 0,
    avgVolume: bar.AvgVo || 0,
    price: bar.C || 0,
    change: parseFloat((calcChangeRate(bar) * 100).toFixed(2)),
  };
}

// ── 立花証券APIから市場全体の出来高・現在値・名前・業種を取得 ──────────────
// 実際の取得（銘柄マスタ・出来高一括取得・並列バッチ処理）はtachibana-server側
// （webapi.js の /ranking-data）で行っている。ranking.js側はそれを1回呼ぶだけ。
// 立花の待ち時間。Vercel の関数は10秒で打ち切られるため、立花が応答しないときでも日足に切り替える時間を残す
// （以前は15秒で、立花が固まると日足に切り替える前に関数ごと落ちていた）。普段の応答は全銘柄で約4秒。
// 自動スキャンの組み立ての持ち時間（8秒）の中で、このあと Redis から控えと日足を読む分も残す
const TACHIBANA_TIMEOUT_MS = 6000;

async function fetchTachibanaRows() {
  const apiUrl = process.env.TACHIBANA_RANKING_API;
  if (!apiUrl) throw new Error("TACHIBANA_RANKING_API not set");

  const headers = {};
  if (process.env.TACHIBANA_RELAY_SECRET) headers["X-Relay-Secret"] = process.env.TACHIBANA_RELAY_SECRET;

  const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(TACHIBANA_TIMEOUT_MS) });
  if (!res.ok) throw new Error("ranking-data " + res.status);
  const json = await res.json();
  const rows = json.rows || [];
  // 0件を成功として控えに保存すると、前の正常な控えを空で上書きしてしまうため失敗扱いにする
  if (!rows.length) throw new Error("ranking-data 0 rows");
  return rows;
}

// 日足のランキング用データ（{ date, rows }）。無い・壊れているときは null
async function readDailyRanking() {
  try {
    let v = await redis.get(RANKING_DAILY_KEY);
    if (typeof v === "string") v = JSON.parse(v);
    if (v && typeof v.date === "string" && Array.isArray(v.rows) && v.rows.length) return v;
  } catch (e) {
    console.warn("[ranking] 日足のランキング用データの読み込みに失敗: " + e.message);
  }
  return null;
}

function jstYmd(ms) {
  const d = new Date(ms + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

// ランキングの元データ（立花の /ranking-data と同じ形の行）と、その出どころ。
// basis: "daily" なら日足だけ。それ以外は 立花 → 取れなければ 立花の控えと日足の新しい方。
// 戻り値: { rows, source: "tachibana" | "tachibana-snapshot" | "yahoo-daily", dataDate }
export async function fetchRankingRows(opts) {
  const basis = opts && opts.basis === "daily" ? "daily" : "auto";
  if (basis === "daily") {
    const daily = await readDailyRanking();
    if (!daily) throw new Error("No daily ranking data");
    return { rows: daily.rows, source: "yahoo-daily", dataDate: daily.date };
  }

  let live = null, liveErr = null;
  try {
    live = await withFallbackDetail("ranking-data", fetchTachibanaRows, hasTradedRows);
  } catch (e) {
    liveErr = e;
  }
  if (live && !live.fromSnapshot) return { rows: live.data, source: "tachibana", dataDate: null };

  const daily = await readDailyRanking();
  const snapshotOk = !!live && hasTradedRows(live.data); // 寄り前に残った「出来高が全銘柄0」の控えは使わない
  const pick = chooseFallback(snapshotOk ? live.savedAt : null, daily ? daily.date : null);
  if (pick === "snapshot") return { rows: live.data, source: "tachibana-snapshot", dataDate: jstYmd(live.savedAt) };
  if (pick === "daily") {
    console.warn("[ranking] 立花のランキングが取れないため、" + daily.date + " の日足を使う（" + ((live && live.error) || liveErr || {}).message + "）");
    return { rows: daily.rows, source: "yahoo-daily", dataDate: daily.date };
  }
  throw liveErr || new Error("No JP ranking data");
}

// 立花証券の行データ（code/name/sector/price/prevClose/volume）を
// 既存コードが扱ってきたbar形状（Code/Vo/C/PrevC等）に変換する
function toBarShape(row) {
  return {
    Code: row.code,
    Name: row.name,
    Sector: row.sector,
    Vo: row.volume,
    C: row.price,
    PrevC: row.prevClose,
  };
}

// dateStrの引数は既存コード（sector.js）との互換のために残しているが、実質的には未使用。
// opts.basis は fetchRankingRows に渡す（"daily" なら日足だけ）
export async function fetchDailyBarsWithFallback(dateStr, opts) {
  const got = await fetchRankingRows(opts);
  if (!got.rows.length) throw new Error("No JP ranking data");
  const bars = got.rows.map(toBarShape);
  return { bars: bars, dateUsed: dateStr, source: got.source, dataDate: got.dataDate };
}

async function getJPRanking(req, opts) {
  const dateStr = getTargetBusinessDay();

  const [nameMap, barsResult] = await Promise.allSettled([
    fetchNameMap(req, opts && opts.basis),
    fetchDailyBarsWithFallback(dateStr, opts),
  ]);

  const names = nameMap.status === "fulfilled" ? nameMap.value : {};
  if (barsResult.status === "rejected") throw barsResult.reason;
  const bars = barsResult.value.bars;

  if (!bars.length) throw new Error("No JP bar data");

  // 出来高上位40
  const byVolume = bars
    .slice()
    .sort(function(a, b) { return (b.Vo || 0) - (a.Vo || 0); })
    .slice(0, 40)
    .map(function(bar) { return mapJPBar(bar, names); });

  // 値上がり率上位：出来高フィルター通過後20件
  // 立花証券からは銘柄別の平均出来高が取れないため、当日全銘柄の出来高の中央値で代替
  const allVols = bars.map(function(b) { return b.Vo || 0; }).sort(function(a, b) { return a - b; });
  const medianVol = allVols[Math.floor(allVols.length / 2)] || 0;

  const byChange = bars
    .slice()
    .sort(function(a, b) { return calcChangeRate(b) - calcChangeRate(a); })
    .filter(function(bar) {
      const avg = bar.AvgVo || medianVol;
      return isVolumeAboveAvg(bar.Vo || 0, avg);
    })
    .slice(0, 20)
    .map(function(bar) { return mapJPBar(bar, names); });

  return { stocks: mergeHybrid(byVolume, byChange), source: barsResult.value.source, dataDate: barsResult.value.dataDate };
}
