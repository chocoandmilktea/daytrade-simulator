// api/sync.js
// お気に入り・お気に入りグループ・スコア履歴・トレード記録・予測ログのデバイス間同期
// TTL: アクセスのたびに90日延長
//
// resource=tachibana-watch / tachibana-quote のときは、立花証券リアルタイム連携用の
// 中継処理を行う。Vercel Hobbyプランのサーバーレス関数は12個までという制限があるため、
// 専用ファイルを新規に増やさず、このファイルに同居させている。
//
// 【データ圧縮について】
// スコア履歴は銘柄が増えるほど大きくなり、そのまま扱うと
//   ・アプリ → Vercel の送信サイズ
//   ・Vercel → Redis の1リクエストあたりのサイズ（1MB）
// の両方で頭打ちになる。そこで、
//   ・受信時: アプリから {gz:"..."} で送られてきたら展開してから読む
//   ・保存時: 常にgzip圧縮して "gz:" 付きの文字列としてRedisへ保存
//   ・取得時: "gz:" で始まっていれば展開する（付いていない過去のデータもそのまま読める）
// という形にして、実データの10〜20分の1程度で保存・送信できるようにしている。

import { Redis } from '@upstash/redis';
import { gzipSync, gunzipSync } from 'zlib';
import { RANKING_DAILY_KEY, isAcceptableDailyDate } from '../src/lib/rankingSource.js';

const redis = Redis.fromEnv();
const TTL = 60 * 60 * 24 * 90; // 90日（秒）

const WATCH_KEY = 'tachibana:watch';
const WATCH_TTL = 60 * 5;
const RELAY_SECRET = process.env.TACHIBANA_RELAY_SECRET;

// TACHIBANA_RELAY_SECRET による認証。未設定時は常に拒否（フェイルクローズ）
function isAuthed(req) {
  return !!RELAY_SECRET && req.headers['x-relay-secret'] === RELAY_SECRET;
}

const GZ_PREFIX = 'gz:';

const SCAN_DEFAULT_LIMIT = 5; // scan-run の limit 既定値（1バッチあたりの銘柄数）

// アプリから届いたリクエストボディを、圧縮の有無にかかわらず素のオブジェクトにして返す
function readBody(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { return {}; }
  }
  if (!body || typeof body !== 'object') return {};
  if (typeof body.gz === 'string') {
    const json = gunzipSync(Buffer.from(body.gz, 'base64')).toString('utf8');
    return JSON.parse(json);
  }
  return body;
}

// Redisへ保存する文字列を作る（常にgzip圧縮する）
function packForRedis(obj) {
  return GZ_PREFIX + gzipSync(Buffer.from(JSON.stringify(obj), 'utf8')).toString('base64');
}

// Redisから読んだ値をオブジェクトに戻す（圧縮前に保存された過去データにも対応）
function unpackFromRedis(data) {
  if (data == null) return null;
  if (typeof data === 'object') return data; // Upstashが自動でJSONに戻した場合
  if (typeof data !== 'string') return null;
  if (data.startsWith(GZ_PREFIX)) {
    const json = gunzipSync(Buffer.from(data.slice(GZ_PREFIX.length), 'base64')).toString('utf8');
    return JSON.parse(json);
  }
  try { return JSON.parse(data); } catch (e) { return null; }
}

async function handleTachibanaWatch(req, res) {
  if (req.method === 'POST') {
    const { ticker } = req.body || {};
    if (!ticker) return res.status(400).json({ error: 'ticker required' });
    await redis.set(WATCH_KEY, JSON.stringify({ ticker, ts: Date.now() }), { ex: WATCH_TTL });
    return res.status(200).json({ ok: true });
  }
  if (req.method === 'GET') {
    if (!isAuthed(req)) return res.status(401).json({ error: 'unauthorized' });
    const data = await redis.get(WATCH_KEY);
    if (!data) return res.status(200).json({ found: false });
    const parsed = typeof data === 'string' ? JSON.parse(data) : data;
    return res.status(200).json({ found: true, ...parsed });
  }
  return res.status(405).json({ error: 'method not allowed' });
}

// 休場中でも直近の板情報を表示できるよう、長期保存用スナップショットを別途持たせる
const QUOTE_SNAPSHOT_TTL = 60 * 60 * 24 * 3; // 3日（連休を挟んでも切れないように）

async function handleTachibanaQuote(req, res) {
  if (req.method === 'POST') {
    if (!isAuthed(req)) return res.status(401).json({ error: 'unauthorized' });
    const { ticker, fields, updatedAt } = req.body || {};
    if (!ticker) return res.status(400).json({ error: 'ticker required' });
    const payload = JSON.stringify({ ticker, fields, updatedAt: updatedAt || Date.now() });
    await redis.set('tachibana:quote:' + ticker, payload, { ex: 30 });
    await redis.set('tachibana:quote:last:' + ticker, payload, { ex: QUOTE_SNAPSHOT_TTL });
    return res.status(200).json({ ok: true });
  }
  if (req.method === 'GET') {
    const { ticker } = req.query;
    if (!ticker) return res.status(400).json({ error: 'ticker required' });
    const live = await redis.get('tachibana:quote:' + ticker);
    if (live) {
      const parsed = typeof live === 'string' ? JSON.parse(live) : live;
      return res.status(200).json({ found: true, stale: false, ...parsed });
    }
    // ライブ値が無い＝立花証券が閉まっている時間帯。直近の成功データを代わりに返す
    const snapshot = await redis.get('tachibana:quote:last:' + ticker);
    if (!snapshot) return res.status(200).json({ found: false });
    const parsed = typeof snapshot === 'string' ? JSON.parse(snapshot) : snapshot;
    return res.status(200).json({ found: true, stale: true, ...parsed });
  }
  return res.status(405).json({ error: 'method not allowed' });
}

// ── サーバー側スキャン（Phase 2）の窓口 ──────────────────────────────────
// 実処理は api/_scan.js。ここは受け口だけ。立花中継と同じく、Vercel Hobbyの
// 関数12個制限を消費しないよう sync.js に相乗りさせている。
//
// _scan.js は api/stock.js（xlsx読み込みを含む）と src/lib/analyze.js を読み込むため、
// ファイル先頭で静的importすると、スキャンと無関係な呼び出し（デバイス間同期・
// 立花中継。60秒おきに叩かれる）のコールドスタートまで重くなる。
// そのため scan-* が呼ばれた時だけ動的importで読み込む。

// ① 銘柄リストの取得（GET: 現在のリストを返す）
// 保存はサーバー側（_scan.js の buildUniverse）が scan-run の中で行う。
// 以前あった無認証のPOST（アプリから銘柄リストを送りつける口）は廃止した。
async function handleScanUniverse(req, res) {
  if (req.method === 'GET') {
    try {
      const { loadUniverse } = await import('./_scan.js');
      const list = await loadUniverse();
      return res.status(200).json({ count: list.length, universe: list });
    } catch (e) {
      return res.status(500).json({ error: 'load failed: ' + e.message });
    }
  }
  return res.status(405).json({ error: 'method not allowed' });
}

// ② スキャンの実行（Phase 3のスケジューラ＝Railwayから叩かれる）
// 外部から自由に実行されると外部APIへの負荷になるため、立花中継と同じ
// X-Relay-Secret による認証を必須にする
async function handleScanRun(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  if (!isAuthed(req)) return res.status(401).json({ error: 'unauthorized' });
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { return res.status(400).json({ error: 'invalid json' }); }
  }
  body = body || {};
  try {
    const { runScanBatch } = await import('./_scan.js');
    const result = await runScanBatch({
      date: body.date,
      slot: body.slot,
      offset: body.offset,
      limit: body.limit != null ? body.limit : SCAN_DEFAULT_LIMIT,
      host: req.headers.host, // 銘柄リスト組み立て時に自分自身の /api/sector・/api/ranking を叩くため
    });
    // universe未登録・slot不正などは処理不能なので400で返す（呼び出し側が止められるように）
    if (result.error && result.done == null) return res.status(400).json(result);
    // 取得はできたがRedis保存に失敗した場合は500（呼び出し側がリトライを判断できるように）
    if (result.error) return res.status(500).json(result);
    return res.status(200).json(result);
  } catch (e) {
    return res.status(500).json({ error: 'scan failed: ' + e.message });
  }
}

// ③ 保存された結果の確認（動作確認用。フロントへの取り込みはPhase 4）
async function handleScanResult(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'date required' });
  try {
    const { resultKey, SLOT_SESSIONS } = await import('./_scan.js');
    const slots = Object.keys(SLOT_SESSIONS);
    const values = await redis.mget(...slots.map(function (slot) { return resultKey(date, slot); }));
    const out = {};
    let totalCount = 0;
    slots.forEach(function (slot, i) {
      let v = values[i];
      if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { v = null; } }
      if (Array.isArray(v)) { out[slot] = v; totalCount += v.length; }
    });
    return res.status(200).json({ date: date, totalCount: totalCount, slots: out });
  } catch (e) {
    return res.status(500).json({ error: 'load failed: ' + e.message });
  }
}

// ④ 複数銘柄の立花の時価（GET ?codes=7203,6758）。手動スキャンが1回につき1回だけ呼ぶ
// tachibana-server の /quotes へ中継する。合言葉はサーバー側の環境変数から付けるため、ブラウザには渡さない。
// 日本時間の平日 9:00〜15:30 以外は立花を呼ばずに outside:true を返す（アプリは Yahoo の値を使う）。
// 失敗（時間切れ4秒・tachibana-server の 502 など）は 502 で返す。控え値（withFallback）は使わない
//
// 合言葉なしで受け付けるため、立花を呼ぶ回数に全体で1分あたり QUOTES_RATE_LIMIT 回の上限を付ける。
// 上限を超えたら立花を呼ばずに 429 を返す（アプリは失敗として Yahoo の値で計算する）。
// 自動スキャン（api/_scan.js）はこの中継を通らず stock.js の fetchTachibanaQuotes を直接呼ぶため、数に入らない
const QUOTES_RATE_LIMIT = 10;      // 1分あたりの回数の上限（全体で）
const QUOTES_RATE_TTL = 70;        // 分ごとの数のキーを消すまでの秒数（分の切り替わりをまたいでも数え直さないよう少し長め）
const QUOTES_RATE_PREFIX = 'tachibana:quotes:count:';
// 日本株の銘柄コードの形: 数字4桁（7203）、または先頭が数字で数字と英字の4文字（285A・130A）
const JP_CODE_RE = /^[0-9][0-9A-Z]{3}$/;

// 今の分の数を1つ増やして返す。キーは「分」ごと（Unix 分）で、最初の1回で TTL 付きで作る。
// 数えるのは incr（Redis 側で1つ増やす）なので、同時に呼ばれても数え漏れない
async function countQuotesCall() {
  const key = QUOTES_RATE_PREFIX + Math.floor(Date.now() / 60000);
  await redis.set(key, 0, { nx: true, ex: QUOTES_RATE_TTL });
  return await redis.incr(key);
}

async function handleTachibanaQuotes(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
  const { isTachibanaQuoteTime, TACHIBANA_QUOTES_MAX } = await import('../src/lib/marketState.js');
  const raw = String(req.query.codes || '').split(',').map(function (c) { return c.trim().toUpperCase().replace(/\.T$/, ''); })
    .filter(function (c) { return c !== ''; });
  if (!raw.length) return res.status(400).json({ error: 'codes required' });
  // 日本株のコードの形でないものが1つでもあれば、まとめて受け付けない
  const bad = raw.filter(function (c) { return !JP_CODE_RE.test(c); });
  if (bad.length) return res.status(400).json({ error: 'invalid codes: ' + bad.slice(0, 5).join(',') });
  const seen = {};
  const codes = raw.filter(function (c) { if (seen[c]) return false; seen[c] = true; return true; });
  if (codes.length > TACHIBANA_QUOTES_MAX) return res.status(400).json({ error: 'too many codes (max ' + TACHIBANA_QUOTES_MAX + ')' });
  if (!isTachibanaQuoteTime()) return res.status(200).json({ outside: true, quotes: [] });
  // 回数の上限。数えられない（Redis の失敗）ときも立花は呼ばない（上限を確かめられないまま呼ばないため）
  let count;
  try {
    count = await countQuotesCall();
  } catch (e) {
    console.log('[tachibana-quotes] 回数の記録に失敗: ' + e.message);
    return res.status(503).json({ error: 'rate counter unavailable' });
  }
  if (count > QUOTES_RATE_LIMIT) {
    return res.status(429).json({ error: 'too many requests (max ' + QUOTES_RATE_LIMIT + ' per minute)' });
  }
  try {
    // api/stock.js は xlsx を読み込むため、他の resource のコールドスタートを重くしないよう動的importにする
    const { fetchTachibanaQuotes } = await import('./stock.js');
    return res.status(200).json(await fetchTachibanaQuotes(codes));
  } catch (e) {
    console.log('[tachibana-quotes] 取得失敗: ' + e.message);
    return res.status(502).json({ error: e.message });
  }
}

// ⑤ 札の答え合わせの結果（daytrade-data が毎晩 POST し、アプリが GET で読む）
// POST: 合言葉必須。JSON のオブジェクトで version と updatedAt を持つものだけ受け付け、
//       中身はそのまま1つのキーへ上書きで保存する（期限なし）。version・updatedAt 以外の中身は検査しない
//       （結果の形は daytrade-data 側で決めるため）。REVIEW_RESULT_MAX_BYTES を超えたら保存せず 413
// GET : 認証なし。保存されている JSON をそのまま返す。まだ無ければ null（200）
const REVIEW_RESULT_KEY = 'review:result';
const REVIEW_RESULT_MAX_BYTES = 900 * 1024; // Upstash の1リクエスト1MBに余裕を残す
async function handleReviewResult(req, res) {
  if (req.method === 'POST') {
    if (!isAuthed(req)) return res.status(401).json({ error: 'unauthorized' });
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { return res.status(400).json({ error: 'invalid json' }); }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'object required' });
    if (body.version == null || body.updatedAt == null) return res.status(400).json({ error: 'version and updatedAt required' });
    const json = JSON.stringify(body);
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > REVIEW_RESULT_MAX_BYTES) return res.status(413).json({ error: 'too large', bytes: bytes, max: REVIEW_RESULT_MAX_BYTES });
    try {
      await redis.set(REVIEW_RESULT_KEY, json);
      return res.status(200).json({ ok: true, bytes: bytes });
    } catch (e) {
      return res.status(500).json({ error: 'save failed: ' + e.message });
    }
  }
  if (req.method === 'GET') {
    try {
      let v = await redis.get(REVIEW_RESULT_KEY);
      if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { v = null; } }
      return res.status(200).json(v == null ? null : v);
    } catch (e) {
      return res.status(500).json({ error: 'load failed: ' + e.message });
    }
  }
  return res.status(405).json({ error: 'method not allowed' });
}

// ⑥ 日足のランキング用データ（daytrade-data の scripts/ranking-build.mjs が平日の夕方と朝に POST し、
//    api/ranking.js が立花のランキングを取れないときと寄り前の 8:50 の枠に使う）
// POST: 合言葉必須。{ version, source, date: "YYYY-MM-DD", builtAt, count, rows: [{code,name,sector,price,prevClose,volume}] }。
//       実在しない日付・先の日付、行が RANKING_DAILY_MIN_ROWS 未満（手元の試しの一部だけ等）と、保存済みより古い日付は受け付けない。
//       RANKING_DAILY_MAX_BYTES を超えたら 413。期限 RANKING_DAILY_TTL で ranking:daily へ上書き
// GET : 認証なし。行は返さず { date, builtAt, count, source } だけ（送る側が「もう送ったか」を見るため）。無ければ null
const RANKING_DAILY_MAX_BYTES = 900 * 1024; // Upstash の1リクエスト1MBに余裕を残す
const RANKING_DAILY_TTL = 60 * 60 * 24 * 8; // 8日（秒）。使ってよい古さ（DAILY_MAX_AGE_DAYS＝7日）より先に消えないようにする
const RANKING_DAILY_MIN_ROWS = 1000; // 内国株は約3,700銘柄。これより少なければ全銘柄ぶんではない
async function readRankingDaily() {
  let v = await redis.get(RANKING_DAILY_KEY);
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { v = null; } }
  return v && typeof v === 'object' ? v : null;
}
async function handleRankingDaily(req, res) {
  if (req.method === 'POST') {
    if (!isAuthed(req)) return res.status(401).json({ error: 'unauthorized' });
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { return res.status(400).json({ error: 'invalid json' }); }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'object required' });
    const todayJst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (!isAcceptableDailyDate(body.date, todayJst)) return res.status(400).json({ error: 'date (YYYY-MM-DD, not in the future) required' });
    if (!Array.isArray(body.rows) || body.rows.length < RANKING_DAILY_MIN_ROWS) {
      return res.status(400).json({ error: 'rows too few', rows: Array.isArray(body.rows) ? body.rows.length : null, min: RANKING_DAILY_MIN_ROWS });
    }
    const json = JSON.stringify(body);
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > RANKING_DAILY_MAX_BYTES) return res.status(413).json({ error: 'too large', bytes: bytes, max: RANKING_DAILY_MAX_BYTES });
    try {
      const prev = await readRankingDaily();
      if (prev && typeof prev.date === 'string' && prev.date > body.date) {
        return res.status(409).json({ error: 'older than saved', saved: prev.date, got: body.date });
      }
      await redis.set(RANKING_DAILY_KEY, json, { ex: RANKING_DAILY_TTL });
      return res.status(200).json({ ok: true, date: body.date, rows: body.rows.length, bytes: bytes });
    } catch (e) {
      return res.status(500).json({ error: 'save failed: ' + e.message });
    }
  }
  if (req.method === 'GET') {
    try {
      const v = await readRankingDaily();
      if (!v) return res.status(200).json(null);
      return res.status(200).json({ date: v.date || null, builtAt: v.builtAt || null, count: Array.isArray(v.rows) ? v.rows.length : 0, source: v.source || null });
    } catch (e) {
      return res.status(500).json({ error: 'load failed: ' + e.message });
    }
  }
  return res.status(405).json({ error: 'method not allowed' });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Relay-Secret');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { resource } = req.query;
  if (resource === 'tachibana-watch') return handleTachibanaWatch(req, res);
  if (resource === 'tachibana-quote') return handleTachibanaQuote(req, res);
  if (resource === 'scan-universe') return handleScanUniverse(req, res);
  if (resource === 'scan-run') return handleScanRun(req, res);
  if (resource === 'scan-result') return handleScanResult(req, res);
  if (resource === 'tachibana-quotes') return handleTachibanaQuotes(req, res);
  if (resource === 'review-result') return handleReviewResult(req, res);
  if (resource === 'ranking-daily') return handleRankingDaily(req, res);

  // ここから下はデバイス間同期処理
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId required' });

  const key = 'user:' + userId;

  if (req.method === 'POST') {
    try {
      const { favs, scoreHist, groups, groupNames, appTrades, personalTrades, forecasts, lastSectors, scanSectors } = readBody(req);
      // last_sectors（手元で前回スキャンした業種）と scanSectors（自動スキャン専用の業種。空＝指定なし（全市場））は、
      // 未送信（undefined）の場合は保存済みの値をそのまま残す＝古いアプリからのPOSTで消さない。
      // 自動スキャンの銘柄リストの組み立て（_scan.js）が見るのは scanSectors だけ
      let nextSectors = Array.isArray(lastSectors) ? lastSectors : null;
      let nextScanSectors = Array.isArray(scanSectors) ? scanSectors : undefined;
      if (nextSectors === null || nextScanSectors === undefined) {
        const prev = unpackFromRedis(await redis.get(key));
        if (nextSectors === null) nextSectors = (prev && Array.isArray(prev.lastSectors)) ? prev.lastSectors : [];
        if (nextScanSectors === undefined && prev && Array.isArray(prev.scanSectors)) nextScanSectors = prev.scanSectors;
      }
      await redis.set(key, packForRedis({
        favs: favs || [],
        scoreHist: scoreHist || {},
        groups: groups || {},
        groupNames: groupNames || {},
        appTrades: appTrades || [],
        personalTrades: personalTrades || [],
        forecasts: forecasts || [],
        lastSectors: nextSectors,
        // 一度も設定されていなければ項目ごと持たない（GET では null を返し、アプリは端末の値を変えない）
        ...(nextScanSectors !== undefined ? { scanSectors: nextScanSectors } : {}),
      }), { ex: TTL });
      return res.status(200).json({ ok: true });
    } catch (e) {
      // 展開・保存に失敗した場合は、アプリ側が気づけるようエラーを返す（黙って失敗させない）
      return res.status(500).json({ error: 'save failed: ' + e.message });
    }
  }

  if (req.method === 'GET') {
    try {
      const data = await redis.get(key);
      const parsed = unpackFromRedis(data);
      if (!parsed) {
        return res.status(200).json({ found: false, favs: [], scoreHist: {}, groups: {}, groupNames: {}, appTrades: [], personalTrades: [], forecasts: [], lastSectors: [], scanSectors: null });
      }
      await redis.expire(key, TTL);
      return res.status(200).json({
        found: true,
        favs: parsed.favs || [],
        scoreHist: parsed.scoreHist || {},
        groups: parsed.groups || {},
        groupNames: parsed.groupNames || {},
        appTrades: parsed.appTrades || [],
        personalTrades: parsed.personalTrades || [],
        forecasts: parsed.forecasts || [],
        lastSectors: parsed.lastSectors || [],
        scanSectors: Array.isArray(parsed.scanSectors) ? parsed.scanSectors : null,
      });
    } catch (e) {
      return res.status(500).json({ error: 'load failed: ' + e.message });
    }
  }

  return res.status(405).json({ error: 'method not allowed' });
}
