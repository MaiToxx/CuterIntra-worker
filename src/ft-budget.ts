import { Env } from "./types";

/**
 * Hourly ceiling on calls to the 42 API, counted in D1
 * (migrations/0005_ft_call_budget.sql).
 *
 * The application has 1,200 requests an hour for every student together.
 * Caches, pacing and the pause after a 429 (src/ft-api.ts) are per isolate,
 * and the rate limits (src/rate-limit.ts) have one-minute windows: 10 a
 * minute per login, at several calls each, is more than the hour holds, so
 * one looping client could take logtime, evaluations, coalitions and guest
 * lists down for everyone. Counted here, a login stops at its own cap and the
 * whole worker stops short of 42's limit, wherever the requests land.
 *
 * Same shape as the KV write budget (src/budget.ts): one statement for both
 * rows, so a refusal writes nothing.
 */
export const HOURLY_FT_CALLS_PER_LOGIN = 200;
/** Under 42's 1,200: token requests and what another isolate has in flight. */
export const HOURLY_FT_CALLS = 1000;
/** Events whose guest list one login may ask 42 for in an hour. */
export const HOURLY_EVENTS_PER_LOGIN = 20;

/** The row counting every call (a login hash is 64 hex). */
export const FT_ALL = "*";

const HOUR_MS = 60 * 60 * 1000;
export const utcHour = (now: number): number => Math.floor(now / HOUR_MS);

const SPEND_BOTH_SQL = `INSERT INTO ft_call_budget (hour, login_hash, n)
SELECT ?1, who, 1 FROM (SELECT ?2 AS who UNION ALL SELECT '${FT_ALL}')
WHERE COALESCE((SELECT n FROM ft_call_budget WHERE hour = ?1 AND login_hash = ?2), 0) < ?3
  AND COALESCE((SELECT n FROM ft_call_budget WHERE hour = ?1 AND login_hash = '${FT_ALL}'), 0) < ?4
ON CONFLICT (hour, login_hash) DO UPDATE SET n = n + 1
RETURNING login_hash, n`;

const SPEND_ONE_SQL = `INSERT INTO ft_call_budget (hour, login_hash, n)
SELECT ?1, ?2, 1
WHERE COALESCE((SELECT n FROM ft_call_budget WHERE hour = ?1 AND login_hash = ?2), 0) < ?3
ON CONFLICT (hour, login_hash) DO UPDATE SET n = n + 1
RETURNING login_hash, n`;

/** One warning per key and hour in Workers Logs, not one per refused call. */
let warned = { hour: -1, keys: new Set<string>() };
function warnOnce(hour: number, key: string, what: string): void {
  if (warned.hour !== hour) warned = { hour, keys: new Set() };
  if (warned.keys.has(key)) return;
  warned.keys.add(key);
  console.warn(`[ft-budget] ${what} for ${key.slice(0, 12)}: hourly cap reached`);
}

async function spend(env: Env, sql: string, key: string, caps: number[], what: string, now: number): Promise<boolean> {
  const hour = utcHour(now);
  const db = env.better_intra_d1;
  let rows: { login_hash: string; n: number }[];
  try {
    ({ results: rows } = await db
      .prepare(sql)
      .bind(hour, key, ...caps)
      .all<{ login_hash: string; n: number }>());
  } catch (e) {
    // The budget protects the quota; it must not take the routes down with D1.
    console.warn(`[ft-budget] count failed, call allowed: ${e}`);
    return true;
  }
  if (rows.length === 0) {
    warnOnce(hour, key, what);
    return false;
  }
  if (rows.some((r) => r.login_hash === FT_ALL && r.n === 1)) {
    try {
      await db.prepare("DELETE FROM ft_call_budget WHERE hour < ?").bind(hour - 24).run();
    } catch (e) {
      console.warn(`[ft-budget] prune failed: ${e}`);
    }
  }
  return true;
}

/**
 * Spends one call to 42 for `who` (a login hash) in this hour, before the
 * request. False when the login or the application is at its cap: the caller
 * must not call 42.
 */
export function spendFtCall(env: Env, who: string, now: number = Date.now()): Promise<boolean> {
  return spend(env, SPEND_BOTH_SQL, who, [HOURLY_FT_CALLS_PER_LOGIN, HOURLY_FT_CALLS], "42 call refused", now);
}

/** Spends one of the guest lists `who` may ask 42 for in this hour. */
export function spendEventRead(env: Env, who: string, now: number = Date.now()): Promise<boolean> {
  return spend(env, SPEND_ONE_SQL, `${who}:ev`, [HOURLY_EVENTS_PER_LOGIN], "guest list refused", now);
}
