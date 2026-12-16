// api/_fallbackCache.js
// 立花証券API側が一時的に使えない時（早朝メンテナンス等）に、
// 直前に成功した時のデータをRedisから返すための共通ヘルパー。
//
// ファイル名を "_" で始めているのは、Vercelがこのファイルを
// 個別のAPIエンドポイントとして扱わないようにするため
// （sync.js等から普通のモジュールとしてimportして使う）。

import { Redis } from '@upstash/redis';

const redis = Redis.fromEnv();
const SNAPSHOT_TTL = 60 * 60 * 24 * 3; // 3日分保持（連休を挟んでも切れないように）

/**
 * @param {string} key - データの種類を表す文字列（例: 'ranking:volume', 'topix'）
 * @param {() => Promise<any>} fetchFn - 実際に立花証券APIからデータを取る処理
 * @param {number} [ttlSeconds] - 控えの保存期間（秒）。省略時は SNAPSHOT_TTL（3日）
 */
export async function withFallback(key, fetchFn, ttlSeconds) {
  const snapshotKey = 'snapshot:' + key;
  const ttl = ttlSeconds > 0 ? ttlSeconds : SNAPSHOT_TTL;

  try {
    const data = await fetchFn();
    // 成功したら「最新の引けデータ」として保存しておく
    await redis.set(snapshotKey, JSON.stringify({ data, savedAt: Date.now() }), { ex: ttl });
    return data;
  } catch (err) {
    const cached = await redis.get(snapshotKey);
    if (cached) {
      const parsed = typeof cached === 'string' ? JSON.parse(cached) : cached;
      console.warn(`[fallback] ${key}: 取得失敗のため ${new Date(parsed.savedAt).toLocaleString('ja-JP')} 時点のデータを使用`);
      return parsed.data;
    }
    throw err; // フォールバックも無ければ、元のエラーをそのまま返す
  }
}

/**
 * withFallback と同じだが、控えを使ったかどうかと控えの保存時刻も返す。
 * 控えが古いときに別の取得元（日足）へ切り替えるか判断するため（api/ranking.js）。
 * @param {(data: any) => boolean} [shouldSave] - 控えに残してよい中身か。false なら返すだけで控えは上書きしない
 * @returns {Promise<{data: any, fromSnapshot: boolean, savedAt: number|null, error: Error|null}>}
 *   取得にも控えにも失敗したら例外（元のエラー）
 */
export async function withFallbackDetail(key, fetchFn, shouldSave) {
  const snapshotKey = 'snapshot:' + key;

  try {
    const data = await fetchFn();
    if (!shouldSave || shouldSave(data)) {
      await redis.set(snapshotKey, JSON.stringify({ data, savedAt: Date.now() }), { ex: SNAPSHOT_TTL });
    }
    return { data, fromSnapshot: false, savedAt: null, error: null };
  } catch (err) {
    const cached = await redis.get(snapshotKey);
    if (cached) {
      const parsed = typeof cached === 'string' ? JSON.parse(cached) : cached;
      console.warn(`[fallback] ${key}: 取得失敗のため ${new Date(parsed.savedAt).toLocaleString('ja-JP')} 時点のデータを候補にする`);
      return { data: parsed.data, fromSnapshot: true, savedAt: parsed.savedAt, error: err };
    }
    throw err;
  }
}
