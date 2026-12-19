import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../src/index";
import {
  BUDGET_ALL,
  DAILY_D1_WRITES,
  DAILY_D1_WRITES_PER_LOGIN,
  DAILY_KV_DELETES,
  DAILY_KV_DELETES_PER_LOGIN,
  DAILY_KV_DELETES_PER_LOGIN_WIPE,
  DAILY_KV_DELETES_WIPE,
  DAILY_KV_WRITES,
  DAILY_KV_WRITES_PER_LOGIN,
  DAILY_KV_WRITES_SIGN_IN,
  WIPE_KV_DELETES,
  budgetRes,
  spendD1Write,
  spendKvDeletes,
  spendKvWrite,
  utcDay,
} from "../src/budget";
import { resetRateLimits } from "../src/rate-limit";
import { EXPIRED_SESSIONS_PER_PRUNE, pruneExpiredSessions } from "../src/sessions";
import type { Env } from "../src/types";
import {
  FakeD1,
  FakeKV,
  addSession,
  budgetCount,
  deleteCount,
  makeEnv,
  tokenHash,
} from "./helpers/fake-env";
import { readFixture } from "./helpers/fixtures";

const LOGIN = "7".repeat(64);
const OTHER = "8".repeat(64);
const SESSION = "session-budget";
const NOW = Date.UTC(2026, 8, 25, 12, 0, 0);
const DAY = utcDay(NOW);

/** Sets today's count of `who` (a login hash or '*'). */
function setCount(d1: FakeD1, who: string, n: number, day = DAY): void {
  d1.raw
    .prepare("INSERT OR REPLACE INTO kv_write_budget (day, login_hash, n) VALUES (?, ?, ?)")
    .run(day, who, n);
}

const allRows = (d1: FakeD1) =>
  d1.rows("SELECT day, login_hash, n FROM kv_write_budget ORDER BY day, login_hash");

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetRateLimits();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("spendKvWrite", () => {
  it("counts each write for the login and for the whole namespace", async () => {
    const { env, d1 } = makeEnv();
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(await spendKvWrite(env, OTHER)).toBe(true);
    expect(budgetCount(d1, LOGIN)).toBe(2);
    expect(budgetCount(d1, OTHER)).toBe(1);
    expect(budgetCount(d1, BUDGET_ALL)).toBe(3);
  });

  it("refuses a login at its cap without writing anything, and leaves the others alone", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, LOGIN, DAILY_KV_WRITES_PER_LOGIN - 1);
    setCount(d1, BUDGET_ALL, 500);
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    const before = allRows(d1);
    expect(await spendKvWrite(env, LOGIN)).toBe(false);
    expect(await spendKvWrite(env, LOGIN)).toBe(false);
    // a refusal is free: no row written, the namespace count untouched
    expect(allRows(d1)).toEqual(before);
    expect(await spendKvWrite(env, OTHER)).toBe(true);
    expect(budgetCount(d1, BUDGET_ALL)).toBe(502);
  });

  it("refuses everyone once the namespace is at its cap, without writing", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, BUDGET_ALL, DAILY_KV_WRITES);
    expect(await spendKvWrite(env, LOGIN)).toBe(false);
    expect(allRows(d1)).toEqual([{ day: DAY, login_hash: BUDGET_ALL, n: DAILY_KV_WRITES }]);
  });

  it("counts both rows or neither at the very edge of both caps", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, LOGIN, DAILY_KV_WRITES_PER_LOGIN - 1);
    setCount(d1, BUDGET_ALL, DAILY_KV_WRITES - 1);
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(budgetCount(d1, LOGIN)).toBe(DAILY_KV_WRITES_PER_LOGIN);
    expect(budgetCount(d1, BUDGET_ALL)).toBe(DAILY_KV_WRITES);
    expect(await spendKvWrite(env, OTHER)).toBe(false);
    expect(budgetCount(d1, OTHER)).toBe(0);
  });

  it("lets a sign-in go past the push cap, up to its own", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, BUDGET_ALL, DAILY_KV_WRITES);
    expect(await spendKvWrite(env, LOGIN, { globalCap: DAILY_KV_WRITES_SIGN_IN })).toBe(true);
    setCount(d1, BUDGET_ALL, DAILY_KV_WRITES_SIGN_IN);
    expect(await spendKvWrite(env, OTHER, { globalCap: DAILY_KV_WRITES_SIGN_IN })).toBe(false);
  });

  it("starts afresh each UTC day and prunes what is older than yesterday", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, LOGIN, DAILY_KV_WRITES_PER_LOGIN, DAY - 1);
    setCount(d1, BUDGET_ALL, DAILY_KV_WRITES, DAY - 1);
    setCount(d1, LOGIN, 5, DAY - 2);
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(allRows(d1)).toEqual([
      { day: DAY - 1, login_hash: BUDGET_ALL, n: DAILY_KV_WRITES },
      { day: DAY - 1, login_hash: LOGIN, n: DAILY_KV_WRITES_PER_LOGIN },
      { day: DAY, login_hash: BUDGET_ALL, n: 1 },
      { day: DAY, login_hash: LOGIN, n: 1 },
    ]);
  });

  it("allows the write, and says so, when D1 fails", async () => {
    const { env, d1 } = makeEnv();
    d1.raw.exec("DROP TABLE kv_write_budget");
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(String(warn.mock.calls[0][0])).toContain("[budget] count failed, write allowed");
  });

  it("names the login (shortened) and both counts when it refuses", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, LOGIN, DAILY_KV_WRITES_PER_LOGIN);
    setCount(d1, BUDGET_ALL, 321);
    await spendKvWrite(env, LOGIN);
    const line = String(warn.mock.calls.at(-1)?.[0]);
    expect(line).toContain(LOGIN.slice(0, 12));
    expect(line).not.toContain(LOGIN);
    expect(line).toContain(`login ${DAILY_KV_WRITES_PER_LOGIN}/${DAILY_KV_WRITES_PER_LOGIN}, all 321`);
  });
});

describe("spendKvDeletes", () => {
  it("counts deletes under their own keys, apart from the writes", async () => {
    const { env, d1 } = makeEnv();
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(await spendKvDeletes(env, LOGIN, 1)).toBe(true);
    expect(await spendKvDeletes(env, OTHER, WIPE_KV_DELETES)).toBe(true);
    expect(budgetCount(d1, LOGIN)).toBe(1);
    expect(budgetCount(d1, BUDGET_ALL)).toBe(1);
    expect(deleteCount(d1, LOGIN)).toBe(1);
    expect(deleteCount(d1, OTHER)).toBe(WIPE_KV_DELETES);
    expect(deleteCount(d1, BUDGET_ALL)).toBe(1 + WIPE_KV_DELETES);
  });

  it("refuses a login at its cap without writing, whatever its writes, and leaves the others alone", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, `${LOGIN}:del`, DAILY_KV_DELETES_PER_LOGIN - 1);
    expect(await spendKvDeletes(env, LOGIN, 1)).toBe(true);
    const before = allRows(d1);
    expect(await spendKvDeletes(env, LOGIN, 1)).toBe(false);
    expect(allRows(d1)).toEqual(before);
    expect(await spendKvDeletes(env, OTHER, 1)).toBe(true);
    // a login out of writes can still delete
    setCount(d1, OTHER, DAILY_KV_WRITES_PER_LOGIN);
    expect(await spendKvDeletes(env, OTHER, 1)).toBe(true);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("[budget] KV delete refused");
  });

  it("spends the whole amount or nothing", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, `${BUDGET_ALL}:del`, DAILY_KV_DELETES - 2);
    expect(await spendKvDeletes(env, LOGIN, WIPE_KV_DELETES)).toBe(false);
    expect(deleteCount(d1, LOGIN)).toBe(0);
    expect(deleteCount(d1, BUDGET_ALL)).toBe(DAILY_KV_DELETES - 2);
    expect(await spendKvDeletes(env, LOGIN, 2)).toBe(true);
    expect(deleteCount(d1, BUDGET_ALL)).toBe(DAILY_KV_DELETES);
    expect(await spendKvDeletes(env, OTHER, 1)).toBe(false);
  });

  it("the first delete of a day prunes too", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, `${LOGIN}:del`, 5, DAY - 2);
    setCount(d1, `${LOGIN}:del`, 6, DAY - 1);
    expect(await spendKvDeletes(env, LOGIN, 1)).toBe(true);
    expect(deleteCount(d1, LOGIN, DAY - 2)).toBe(0);
    expect(deleteCount(d1, LOGIN, DAY - 1)).toBe(6);
  });
});

describe("expired sessions", () => {
  const YEAR = 365 * 24 * 60 * 60 * 1000;
  const sessions = (d1: FakeD1) =>
    d1.rows("SELECT login_hash, token_hash FROM sessions ORDER BY login_hash, token_hash");

  it("go with the first write of a UTC day, whoever they belong to, and only then", async () => {
    const { env, d1 } = makeEnv();
    addSession(d1, OTHER, "left-42-long-ago", NOW - YEAR - 1000);
    addSession(d1, OTHER, "still-live", NOW - YEAR + 60_000);
    addSession(d1, LOGIN, "today", NOW);
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(sessions(d1)).toEqual([
      { login_hash: LOGIN, token_hash: tokenHash("today") },
      { login_hash: OTHER, token_hash: tokenHash("still-live") },
    ]);
    // not on every write: the table has no index on the date
    addSession(d1, OTHER, "expired-later", NOW - YEAR - 1000);
    const prepared = d1.prepared.length;
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(d1.prepared.slice(prepared).some((sql) => /DELETE FROM sessions/.test(sql))).toBe(false);
    expect(sessions(d1)).toHaveLength(3);
  });

  it("are removed a bounded number at a time, and a failure does not fail the write", async () => {
    const { env, d1 } = makeEnv();
    for (let i = 0; i < EXPIRED_SESSIONS_PER_PRUNE + 5; i++) {
      d1.raw
        .prepare("INSERT INTO sessions (login_hash, token_hash, created_at) VALUES (?, ?, ?)")
        .run(OTHER, `hash-${i}`, NOW - YEAR - 1000);
    }
    await pruneExpiredSessions(env, NOW);
    expect(sessions(d1)).toHaveLength(5);

    d1.raw.exec("DROP TABLE sessions");
    expect(await spendKvWrite(env, LOGIN)).toBe(true);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("[sessions] prune of expired sessions failed");
  });
});

describe("budgetRes", () => {
  it("is a CORS-readable JSON 503 with the seconds left until 00:00 UTC", async () => {
    const res = budgetRes(NOW);
    expect(res.status).toBe(503);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Retry-After")).toBe(String(12 * 3600));
    expect(await res.json()).toEqual({
      error: "daily_write_budget",
      message: expect.stringContaining("00:00 UTC"),
    });
  });
});

// ---------------------------------------------------------------------------
// The routes that write KV
// ---------------------------------------------------------------------------

function seeded(vars: Partial<Env> = {}) {
  return makeEnv({
    kv: new FakeKV({ [LOGIN]: { sessionTokens: [SESSION], settings: { A: 1 } } }),
    vars,
  });
}

const api = (env: Env, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://w.test${path}${path.includes("?") ? "&" : "?"}login=${LOGIN}`, {
      ...init,
      headers: { Authorization: `Bearer ${SESSION}`, ...(init.headers ?? {}) },
    }),
    env,
  );

const push = (env: Env, settings: Record<string, unknown>) =>
  api(env, "/api/v1/private/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings }),
  });

describe("the daily budget on the routes", () => {
  it("counts a settings push that writes, never one that changes nothing", async () => {
    const { env, d1 } = seeded();
    expect((await push(env, { A: 1 })).status).toBe(200);
    expect(budgetCount(d1, LOGIN)).toBe(0);
    expect((await push(env, { A: 2 })).status).toBe(200);
    expect(budgetCount(d1, LOGIN)).toBe(1);
  });

  it("refuses a push past the cap with 503 daily_write_budget and no KV write", async () => {
    const { env, kv, d1 } = seeded();
    setCount(d1, LOGIN, DAILY_KV_WRITES_PER_LOGIN);
    const res = await push(env, { A: 2 });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("daily_write_budget");
    expect(kv.puts).toEqual([]);
    expect(kv.json(LOGIN).settings).toEqual({ A: 1 });
  });

  it("refuses an image upload past the cap, after checking the file, without a KV write", async () => {
    const { env, kv, d1 } = seeded();
    setCount(d1, BUDGET_ALL, DAILY_KV_WRITES);
    // a file that is not an image is refused for that, and spends nothing
    const junk = await api(env, "/api/v1/private/images?slot=avatar", {
      method: "POST",
      body: "not an image at all",
    });
    expect(junk.status).toBe(415);
    const res = await api(env, "/api/v1/private/images?slot=avatar", {
      method: "POST",
      body: readFixture("gps.png"),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("daily_write_budget");
    expect(kv.puts).toEqual([]);
  });

  it("counts an image delete, and refuses it past the login's 30 a day without touching KV", async () => {
    const { env, kv, d1 } = seeded();
    kv.data.set(`img:${LOGIN}:avatar`, "x");
    expect((await api(env, "/api/v1/private/images?slot=avatar", { method: "DELETE" })).status).toBe(204);
    expect(deleteCount(d1, LOGIN)).toBe(1);
    expect(deleteCount(d1, BUDGET_ALL)).toBe(1);

    setCount(d1, `${LOGIN}:del`, DAILY_KV_DELETES_PER_LOGIN);
    kv.data.set(`img:${LOGIN}:avatar`, "x");
    kv.deletes.length = 0;
    const res = await api(env, "/api/v1/private/images?slot=avatar", { method: "DELETE" });
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(String(12 * 3600));
    expect(((await res.json()) as { error: string }).error).toBe("daily_write_budget");
    expect(kv.deletes).toEqual([]);
    expect(kv.data.has(`img:${LOGIN}:avatar`)).toBe(true);
  });

  it("still wipes a login at its image delete cap, and past the namespace's image cap", async () => {
    const { env, kv, d1 } = seeded();
    setCount(d1, `${LOGIN}:del`, DAILY_KV_DELETES_PER_LOGIN);
    setCount(d1, `${BUDGET_ALL}:del`, DAILY_KV_DELETES);
    kv.data.set(`img:${LOGIN}:banner`, "x");
    expect((await api(env, "/api/v1/private/settings?all=true", { method: "DELETE" })).status).toBe(200);
    expect(kv.data.has(LOGIN)).toBe(false);
    expect(kv.data.has(`img:${LOGIN}:banner`)).toBe(false);
    expect(deleteCount(d1, LOGIN)).toBe(DAILY_KV_DELETES_PER_LOGIN + WIPE_KV_DELETES);
    expect(deleteCount(d1, BUDGET_ALL)).toBe(DAILY_KV_DELETES + WIPE_KV_DELETES);
  });

  for (const [what, key, n] of [
    ["the namespace has no delete left", `${BUDGET_ALL}:del`, DAILY_KV_DELETES_WIPE - WIPE_KV_DELETES + 1],
    ["one login wiped all day", `${LOGIN}:del`, DAILY_KV_DELETES_PER_LOGIN_WIPE - WIPE_KV_DELETES + 1],
  ] as const) {
    it(`refuses a wipe when ${what}: 503, nothing deleted, the session kept for a retry`, async () => {
      const { env, kv, d1 } = seeded();
      d1.raw.exec(`INSERT INTO users (hash) VALUES ('${LOGIN}')`);
      setCount(d1, key, n);
      const res = await api(env, "/api/v1/private/settings?all=true", { method: "DELETE" });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe("daily_write_budget");
      expect(kv.deletes).toEqual([]);
      expect(kv.data.has(LOGIN)).toBe(true);
      expect(d1.rows("SELECT hash FROM users")).toEqual([{ hash: LOGIN }]);
      expect((await api(env, "/api/v1/private/settings")).status).toBe(200);
    });
  }

  it("never refuses a sign-out, an image delete or a wipe for the writes spent", async () => {
    const { env, kv, d1 } = seeded();
    setCount(d1, LOGIN, DAILY_KV_WRITES_PER_LOGIN);
    setCount(d1, BUDGET_ALL, DAILY_KV_WRITES_SIGN_IN);
    kv.data.set(`img:${LOGIN}:avatar`, "x");
    expect((await api(env, "/api/v1/private/images?slot=avatar", { method: "DELETE" })).status).toBe(204);
    expect((await api(env, "/api/v1/private/settings?all=true", { method: "DELETE" })).status).toBe(200);
    expect(kv.data.has(LOGIN)).toBe(false);
    // the day's count stays: a wipe must not reset the cap
    expect(budgetCount(d1, LOGIN)).toBe(DAILY_KV_WRITES_PER_LOGIN);
  });
});

// ---------------------------------------------------------------------------
// D1-only writes (the 2026-12-19 audit): 100,000 rows written a day, shared
// ---------------------------------------------------------------------------

describe("spendD1Write", () => {
  it("counts under its own keys, apart from the KV writes and deletes", async () => {
    const { env, d1 } = makeEnv();
    expect(await spendD1Write(env, LOGIN)).toBe(true);
    expect(await spendD1Write(env, LOGIN)).toBe(true);
    expect(await spendD1Write(env, OTHER)).toBe(true);
    expect(budgetCount(d1, `${LOGIN}:d1`)).toBe(2);
    expect(budgetCount(d1, `${OTHER}:d1`)).toBe(1);
    expect(budgetCount(d1, `${BUDGET_ALL}:d1`)).toBe(3);
    expect(budgetCount(d1, LOGIN)).toBe(0);
    expect(budgetCount(d1, BUDGET_ALL)).toBe(0);
  });

  it("refuses a login at its cap without writing, and leaves the others alone", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, `${LOGIN}:d1`, DAILY_D1_WRITES_PER_LOGIN);
    const before = allRows(d1);
    expect(await spendD1Write(env, LOGIN)).toBe(false);
    expect(allRows(d1)).toEqual(before);
    expect(await spendD1Write(env, OTHER)).toBe(true);
  });

  it("refuses everyone once the namespace is at its cap", async () => {
    const { env, d1 } = makeEnv();
    setCount(d1, `${BUDGET_ALL}:d1`, DAILY_D1_WRITES);
    expect(await spendD1Write(env, OTHER)).toBe(false);
    expect(budgetCount(d1, `${OTHER}:d1`)).toBe(0);
  });

  it("keeps the whole day's rows far under D1's 100,000 even for the heaviest writes", () => {
    // the write (4 rows with index entries at most) + the login's and the namespace's budget row
    expect(DAILY_D1_WRITES * (4 + 2)).toBeLessThan(100_000);
  });

  it("allows the write, and says so, when D1 fails", async () => {
    const { env, d1 } = makeEnv();
    d1.raw.exec("DROP TABLE kv_write_budget");
    expect(await spendD1Write(env, LOGIN)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("count failed, D1 write allowed"));
  });
});

describe("the D1 write budget on the routes", () => {
  const ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:budget test\r\nEND:VCALENDAR";
  const TOKEN_A = "11111111-1111-4111-8111-111111111111";
  const json = { "Content-Type": "application/json" };

  it("counts a calendar upload and refuses it at the login's cap, storing nothing", async () => {
    const { env, d1 } = seeded();
    const upload = () =>
      api(env, "/api/v1/private/calendar/update", { method: "POST", headers: json, body: JSON.stringify({ ics: ICS }) });
    expect((await upload()).status).toBe(200);
    expect(budgetCount(d1, `${LOGIN}:d1`)).toBe(1);
    d1.raw.exec("DELETE FROM calendar_ics");
    setCount(d1, `${LOGIN}:d1`, DAILY_D1_WRITES_PER_LOGIN);
    const res = await upload();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("daily_write_budget");
    expect(d1.rows("SELECT login_hash FROM calendar_ics")).toEqual([]);
  });

  it("counts a calendar link registration and refuses it at the namespace's cap, storing nothing", async () => {
    const { env, d1 } = seeded();
    const register = (token: string) =>
      api(env, "/api/v1/private/calendar/token", { method: "POST", headers: json, body: JSON.stringify({ token }) });
    expect((await register(TOKEN_A)).status).toBe(200);
    expect(budgetCount(d1, `${LOGIN}:d1`)).toBe(1);
    setCount(d1, `${BUDGET_ALL}:d1`, DAILY_D1_WRITES);
    const res = await register("22222222-2222-4222-8222-222222222222");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("daily_write_budget");
    expect(d1.rows("SELECT token FROM calendar_tokens WHERE revoked_at IS NULL")).toEqual([{ token: TOKEN_A }]);
  });

  it("does not charge a registration that is only answered again (the same link sent twice)", async () => {
    const { env, d1 } = seeded();
    const register = () =>
      api(env, "/api/v1/private/calendar/token", { method: "POST", headers: json, body: JSON.stringify({ token: TOKEN_A }) });
    await register();
    await register();
    expect(budgetCount(d1, `${LOGIN}:d1`)).toBe(1);
  });

  it("refuses a subject report that would write, at the cap: no row, no download is kept", async () => {
    const { env, d1 } = seeded();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("%PDF-1.5\n/ModDate (D:20260811161924Z)", { status: 200 })),
    );
    setCount(d1, `${LOGIN}:d1`, DAILY_D1_WRITES_PER_LOGIN);
    const res = await api(env, "/api/v1/private/subjects/report", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ items: [{ slug: "libft", url: "https://cdn.intra.42.fr/pdf/pdf/1/en.subject.pdf" }] }),
    });
    vi.unstubAllGlobals();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("daily_write_budget");
    expect(d1.rows("SELECT slug FROM subjects")).toEqual([]);
    expect(d1.rows("SELECT slug FROM subject_reports")).toEqual([]);
  });

  it("charges a seed and a pending report one unit each, and a known link nothing", async () => {
    const { env, d1 } = seeded();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("%PDF-1.5\n/ModDate (D:20260811161924Z)", { status: 200 })),
    );
    const report = (id: number) =>
      api(env, "/api/v1/private/subjects/report", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ items: [{ slug: "libft", url: `https://cdn.intra.42.fr/pdf/pdf/${id}/en.subject.pdf` }] }),
      });
    expect((await report(1)).status).toBe(200); // seed
    expect(budgetCount(d1, `${LOGIN}:d1`)).toBe(1);
    expect((await report(2)).status).toBe(200); // pending: one login's word
    expect(budgetCount(d1, `${LOGIN}:d1`)).toBe(2);
    // the same known link again writes nothing and costs nothing
    expect((await report(1)).status).toBe(200);
    expect(budgetCount(d1, `${LOGIN}:d1`)).toBe(2);
    vi.unstubAllGlobals();
  });
});
