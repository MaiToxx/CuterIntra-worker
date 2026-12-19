import { Env } from "./types";
import { pruneExpiredSessions } from "./sessions";
import { errorRes } from "./utils";

/**
 * Daily ceiling on KV writes and deletes, counted in D1
 * (migrations/0003_kv_write_budget.sql).
 *
 * The namespace shares 1,000 writes a day on the free plan and past that
 * every put throws until 00:00 UTC, for every student: no sign-in record, no
 * push, no upload. The rate limits (src/rate-limit.ts) only have one-minute
 * windows: 10 a minute per login is 14,400 a day, so one looping client, or
 * one buggy build, could spend the day's budget in under two hours, and
 * nothing said who. Counted in D1, which has no read replica (a KV counter
 * could be read 60 s stale by a loop) and allows 100,000 row writes a day:
 * at most two rows written per allowed KV write, none for a refusal.
 *
 * Counted: the KV writes a student can repeat (settings push, image upload,
 * the record a first sign-in creates), and, under their own keys and caps,
 * the KV deletes (an image delete, the five of a wipe). Not counted: the JWKS
 * cache and the announcement (a few a day), and sign-out, which no longer
 * touches KV. The caps leave the rest of the 1,000 to those.
 */
export const DAILY_KV_WRITES_PER_LOGIN = 200;
export const DAILY_KV_WRITES = 900;
/**
 * Sign-ins may go further than pushes: a student who cannot sign in cannot
 * do anything, and a first sign-in's record is one write per new student.
 */
export const DAILY_KV_WRITES_SIGN_IN = 980;

/**
 * KV deletes are a quota of their own, 1,000 a day for the namespace too, and
 * past it "Wipe all data" fails for everyone until 00:00 UTC. They were not
 * counted: an image delete loop at the rate limit spent them in under two
 * hours. A student has three image slots: 30 deletes a day is far above any
 * real use.
 */
export const DAILY_KV_DELETES_PER_LOGIN = 30;
export const DAILY_KV_DELETES = 900;
/**
 * What one "Wipe all data" deletes: the three image slots, the record, and the
 * record again once the sessions are gone (a push already running may have
 * written it back in between).
 */
export const WIPE_KV_DELETES = 5;
/**
 * A wipe goes past the image deletes' caps, like a sign-in past the pushes':
 * a student who deleted images all day must still be able to take everything
 * off the server. Its own ceiling per login (20 wipes a day, each needing a
 * new sign-in) is only there so that one login cannot spend the namespace's
 * day; the namespace's is KV's own limit, past which the deletes would throw
 * anyway.
 */
export const DAILY_KV_DELETES_PER_LOGIN_WIPE = 100;
export const DAILY_KV_DELETES_WIPE = 1000;

/**
 * D1-only writes are the third quota: the free plan allows 100,000 rows written
 * a day, and the rate limit alone (10 a minute per login, 14,400 a day) let
 * one student spend 15,000 to 80,000 of them with calendar uploads, calendar
 * link registrations, sign-ins or subject reports (2026-12-19 audit), two or
 * three accounts spending the day. Past it every query of every route fails,
 * and the budgets here and in src/ft-budget.ts, which allow the call when D1
 * errs, stop protecting KV and the 42 quota too.
 *
 * One unit is one such write. A unit costs the write itself (one to four rows
 * with their index entries) plus the two budget rows spendD1Write() updates,
 * so six rows at the very most and about three for the usual write. The
 * namespace cap leaves the day's rows well under 100,000 even if every unit
 * were the heaviest write (15,000 x 6 = 90,000, and typically about 45,000), which
 * also leaves room for what is not counted: the settings pushes and uploads
 * of the KV budget, the 42 call counters, wipes. 300 a day per login is far
 * above real use (a calendar upload per profile visit, a few sign-ins).
 */
export const DAILY_D1_WRITES_PER_LOGIN = 300;
export const DAILY_D1_WRITES = 15_000;

/** The row counting the whole namespace (a login hash is 64 hex). */
export const BUDGET_ALL = "*";
/** Suffix of the rows counting deletes: `<login hash>:del` and `*:del`. */
export const DELETES = ":del";
/** Suffix of the rows counting D1-only writes: `<login hash>:d1` and `*:d1`. */
export const D1_WRITES = ":d1";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days since the epoch in UTC: KV's daily limits reset at 00:00 UTC. */
export const utcDay = (now: number): number => Math.floor(now / DAY_MS);

/**
 * One statement for both rows, so a refusal writes nothing: the source rows
 * (?2, the login's, and ?3, the namespace's) are only produced while both
 * counts plus the amount spent (?4) stay within their caps (?5, ?6), and
 * SQLite evaluates those reads before the first insert (the SELECT reads the
 * table being written, so its result is computed first). Past a cap the
 * upsert has no row to write and RETURNING answers none.
 */
const SPEND_SQL = `INSERT INTO kv_write_budget (day, login_hash, n)
SELECT ?1, who, ?4 FROM (SELECT ?2 AS who UNION ALL SELECT ?3)
WHERE COALESCE((SELECT n FROM kv_write_budget WHERE day = ?1 AND login_hash = ?2), 0) + ?4 <= ?5
  AND COALESCE((SELECT n FROM kv_write_budget WHERE day = ?1 AND login_hash = ?3), 0) + ?4 <= ?6
ON CONFLICT (day, login_hash) DO UPDATE SET n = n + excluded.n
RETURNING login_hash, n`;

export interface SpendOptions {
  /** Cap of the login's row: the default of what is spent unless said otherwise. */
  loginCap?: number;
  /** Cap of the namespace row: the default of what is spent unless said otherwise. */
  globalCap?: number;
  now?: number;
}

interface Spend {
  /** "write" or "delete", for the logs. */
  what: string;
  loginHash: string;
  /** "" for the writes, DELETES for the deletes. */
  suffix: string;
  amount: number;
  loginCap: number;
  globalCap: number;
  now: number;
}

/**
 * Spends `amount` units of the login's day and of the namespace's. False
 * when either would go past its cap: nothing is counted and the caller must
 * not touch KV. If D1 fails the operation is allowed (and logged): the
 * budget protects KV, it must not take the writes down with it.
 */
async function spend(env: Env, s: Spend): Promise<boolean> {
  const day = utcDay(s.now);
  const db = env.better_intra_d1;
  const who = s.loginHash + s.suffix;
  const all = BUDGET_ALL + s.suffix;
  let rows: { login_hash: string; n: number }[];
  try {
    ({ results: rows } = await db
      .prepare(SPEND_SQL)
      .bind(day, who, all, s.amount, s.loginCap, s.globalCap)
      .all<{ login_hash: string; n: number }>());
  } catch (e) {
    console.warn(`[budget] count failed, ${s.what} allowed: ${e}`);
    return true;
  }
  if (rows.length === 0) {
    await logRefusal(env, day, s, who, all);
    return false;
  }
  // The first write (or delete) of a UTC day prunes: yesterday stays, to
  // tell who spent the budget after an incident (SELECT * FROM
  // kv_write_budget ORDER BY n DESC).
  if (rows.some((r) => r.login_hash === all && r.n === s.amount)) {
    try {
      await db.prepare("DELETE FROM kv_write_budget WHERE day < ?").bind(day - 1).run();
    } catch (e) {
      console.warn(`[budget] prune failed: ${e}`);
    }
    // Expired sessions go here too: this is the one place that runs about
    // once a day whoever signs in, and a session row was only ever removed
    // by its own login's next sign-in, which a student who left never makes.
    await pruneExpiredSessions(env, s.now);
  }
  return true;
}

/**
 * Spends one KV write of `loginHash` for today, before the put. False when
 * the login or the namespace is at its cap: the caller must not write.
 */
export function spendKvWrite(
  env: Env,
  loginHash: string,
  opts: SpendOptions = {},
): Promise<boolean> {
  return spend(env, {
    what: "write",
    loginHash,
    suffix: "",
    amount: 1,
    loginCap: opts.loginCap ?? DAILY_KV_WRITES_PER_LOGIN,
    globalCap: opts.globalCap ?? DAILY_KV_WRITES,
    now: opts.now ?? Date.now(),
  });
}

/**
 * Spends one D1-only write of `loginHash` for today, before it is made (see
 * DAILY_D1_WRITES). False at a cap: the caller must not write and answers
 * budgetRes(). Allowed, and logged, when D1 fails: like the KV budget, it
 * must not take the routes down with it.
 */
export function spendD1Write(
  env: Env,
  loginHash: string,
  opts: SpendOptions = {},
): Promise<boolean> {
  return spend(env, {
    what: "D1 write",
    loginHash,
    suffix: D1_WRITES,
    amount: 1,
    loginCap: opts.loginCap ?? DAILY_D1_WRITES_PER_LOGIN,
    globalCap: opts.globalCap ?? DAILY_D1_WRITES,
    now: opts.now ?? Date.now(),
  });
}

/**
 * Spends `amount` KV deletes of `loginHash` for today, before they are made,
 * all of them or none. False at a cap: the caller must not delete.
 */
export function spendKvDeletes(
  env: Env,
  loginHash: string,
  amount: number,
  opts: SpendOptions = {},
): Promise<boolean> {
  return spend(env, {
    what: "delete",
    loginHash,
    suffix: DELETES,
    amount,
    loginCap: opts.loginCap ?? DAILY_KV_DELETES_PER_LOGIN,
    globalCap: opts.globalCap ?? DAILY_KV_DELETES,
    now: opts.now ?? Date.now(),
  });
}

/**
 * Names the login (its hash, shortened) and both counts in Workers Logs:
 * the rate limits made abuse slow but not attributable.
 */
async function logRefusal(env: Env, day: number, s: Spend, who: string, all: string): Promise<void> {
  let counts = "?";
  try {
    const { results } = await env.better_intra_d1
      .prepare("SELECT login_hash, n FROM kv_write_budget WHERE day = ? AND login_hash IN (?, ?)")
      .bind(day, who, all)
      .all<{ login_hash: string; n: number }>();
    const of = (key: string) => results.find((r) => r.login_hash === key)?.n ?? 0;
    counts = `login ${of(who)}/${s.loginCap}, all ${of(all)}`;
  } catch {}
  console.warn(`[budget] KV ${s.what} refused for ${s.loginHash.slice(0, 12)}: ${counts}`);
}

/**
 * The refusal. 503, not 429: every extension build retries a 429 every 65 s
 * ("busy"), which would go on all day at one KV read a try, while any other
 * 5xx is "rejected", retried three times by the hub at most.
 */
export function budgetRes(now: number = Date.now()): Response {
  const retryAfter = Math.ceil(((utcDay(now) + 1) * DAY_MS - now) / 1000);
  return errorRes(
    "daily_write_budget",
    "Daily write budget reached, try again after 00:00 UTC",
    503,
    { "Retry-After": String(retryAfter) },
  );
}
