import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../src/index";
import { ftGet, resetFtApi } from "../src/ft-api";
import {
  FT_ALL,
  HOURLY_EVENTS_PER_LOGIN,
  HOURLY_FT_CALLS,
  HOURLY_FT_CALLS_PER_LOGIN,
  spendEventRead,
  spendFtCall,
  utcHour,
} from "../src/ft-budget";
import { resetEventAttendeesCache } from "../src/handlers/event-attendees";
import { resetRateLimits } from "../src/rate-limit";
import { addSession, makeEnv, tokenHash, type FakeD1 } from "./helpers/fake-env";

/**
 * The hourly cap on calls to the 42 API (src/ft-budget.ts), counted in D1 so
 * that it holds across isolates, and the pause after a refused token.
 */
const LOGIN = tokenHash("alepayen");
const OTHER = tokenHash("bob");
const SESSION = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const APP = { FT_CLIENT_ID: "u-s4t2ud-" + "a".repeat(64), FT_CLIENT_SECRET: "s-s4t2ud-" + "b".repeat(64) };
const NOW = Date.parse("2026-11-23T10:30:00Z");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const count = (d1: FakeD1, key: string, hour = utcHour(NOW)): number =>
  (d1.rows("SELECT n FROM ft_call_budget WHERE hour = ? AND login_hash = ?", hour, key)[0] as { n: number } | undefined)
    ?.n ?? 0;
const fill = (d1: FakeD1, key: string, n: number, hour = utcHour(NOW)) =>
  d1.raw.prepare("INSERT OR REPLACE INTO ft_call_budget (hour, login_hash, n) VALUES (?, ?, ?)").run(hour, key, n);

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetFtApi();
  resetEventAttendeesCache();
  resetRateLimits();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("spendFtCall", () => {
  it("counts the login and the whole worker, one row each per hour", async () => {
    const { env, d1 } = makeEnv({ vars: APP });
    expect(await spendFtCall(env, LOGIN, NOW)).toBe(true);
    expect(await spendFtCall(env, LOGIN, NOW)).toBe(true);
    expect(await spendFtCall(env, OTHER, NOW)).toBe(true);
    expect(count(d1, LOGIN)).toBe(2);
    expect(count(d1, OTHER)).toBe(1);
    expect(count(d1, FT_ALL)).toBe(3);
  });

  it("refuses a login at its cap without writing, and leaves the others alone", async () => {
    const { env, d1 } = makeEnv({ vars: APP });
    fill(d1, LOGIN, HOURLY_FT_CALLS_PER_LOGIN);
    fill(d1, FT_ALL, HOURLY_FT_CALLS_PER_LOGIN);
    expect(await spendFtCall(env, LOGIN, NOW)).toBe(false);
    expect(count(d1, LOGIN)).toBe(HOURLY_FT_CALLS_PER_LOGIN);
    expect(count(d1, FT_ALL)).toBe(HOURLY_FT_CALLS_PER_LOGIN);
    expect(await spendFtCall(env, OTHER, NOW)).toBe(true);
    // the next hour starts from zero
    expect(await spendFtCall(env, LOGIN, NOW + 60 * 60_000)).toBe(true);
  });

  it("refuses everyone once the worker is at its cap", async () => {
    const { env, d1 } = makeEnv({ vars: APP });
    fill(d1, FT_ALL, HOURLY_FT_CALLS);
    expect(await spendFtCall(env, LOGIN, NOW)).toBe(false);
    expect(count(d1, LOGIN)).toBe(0);
  });

  it("the first call of an hour deletes rows older than a day", async () => {
    const { env, d1 } = makeEnv({ vars: APP });
    fill(d1, LOGIN, 5, utcHour(NOW) - 30);
    fill(d1, LOGIN, 7, utcHour(NOW) - 2);
    await spendFtCall(env, LOGIN, NOW);
    expect(count(d1, LOGIN, utcHour(NOW) - 30)).toBe(0);
    expect(count(d1, LOGIN, utcHour(NOW) - 2)).toBe(7);
  });

  it("allows the call when D1 fails: the budget must not take the routes down", async () => {
    const { env } = makeEnv({ vars: APP });
    const broken = { ...env, better_intra_d1: { prepare: () => { throw new Error("D1 down"); } } };
    expect(await spendFtCall(broken as never, LOGIN, NOW)).toBe(true);
  });
});

describe("spendEventRead", () => {
  it("has its own count per login, apart from the calls", async () => {
    const { env, d1 } = makeEnv({ vars: APP });
    for (let i = 0; i < HOURLY_EVENTS_PER_LOGIN; i++) expect(await spendEventRead(env, LOGIN, NOW)).toBe(true);
    expect(await spendEventRead(env, LOGIN, NOW)).toBe(false);
    expect(await spendEventRead(env, OTHER, NOW)).toBe(true);
    expect(count(d1, `${LOGIN}:ev`)).toBe(HOURLY_EVENTS_PER_LOGIN);
    expect(count(d1, LOGIN)).toBe(0);
    expect(count(d1, FT_ALL)).toBe(0);
  });
});

describe("ftGet", () => {
  it("spends one call before asking 42, and answers quota without asking at the cap", async () => {
    const { env, d1 } = makeEnv({ vars: APP });
    fetchMock
      .mockResolvedValueOnce(json({ access_token: "app-token", expires_in: 7200 }))
      .mockResolvedValueOnce(json([]));
    expect((await ftGet(env, LOGIN, "/v2/campus")).ok).toBe(true);
    const hour = utcHour(Date.now());
    expect(count(d1, LOGIN, hour)).toBe(1);

    fill(d1, LOGIN, HOURLY_FT_CALLS_PER_LOGIN, hour);
    expect(await ftGet(env, LOGIN, "/v2/campus")).toEqual({ ok: false, reason: "quota" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("after 42 refuses the application, asks for no token for fifteen minutes", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { env } = makeEnv({ vars: APP });
    fetchMock.mockImplementation(async () => json({ error: "invalid_client" }, 401));
    expect(await ftGet(env, LOGIN, "/v2/campus")).toEqual({ ok: false, reason: "upstream" });
    expect(await ftGet(env, LOGIN, "/v2/campus")).toEqual({ ok: false, reason: "upstream" });
    expect(await ftGet(env, OTHER, "/v2/campus")).toEqual({ ok: false, reason: "upstream" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW + 16 * 60_000);
    await ftGet(env, LOGIN, "/v2/campus");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("a route at the cap", () => {
  it("answers 429 with Retry-After and does not call 42", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { env, d1 } = makeEnv({ vars: APP });
    addSession(d1, LOGIN, SESSION);
    fill(d1, FT_ALL, HOURLY_FT_CALLS, utcHour(Date.now()));
    const res = await worker.fetch(
      new Request(`https://w.test/api/v1/private/events/attendees?login=${LOGIN}&user=alepayen&event=45935`, {
        headers: { Authorization: `Bearer ${SESSION}` },
      }),
      env as never,
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("600");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
