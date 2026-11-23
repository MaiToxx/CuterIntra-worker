import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { FT_API, ftGet, resetFtApi, type FtResult } from "../src/ft-api";
import { makeEnv, tokenHash } from "./helpers/fake-env";

/**
 * The client of the 42 API (src/ft-api.ts): what protects the application's
 * quota inside one isolate. The D1 budget and the pause after a refused
 * token are in tests/ft-budget.test.ts.
 */
const LOGIN = tokenHash("alepayen");
const APP = { FT_CLIENT_ID: "u-s4t2ud-" + "a".repeat(64), FT_CLIENT_SECRET: "s-s4t2ud-" + "b".repeat(64) };
const NOW = Date.parse("2026-11-23T10:30:00Z");
const TOKEN_URL = `${FT_API}/oauth/token`;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const tokenRes = (value = "app-token") => json({ access_token: value, expires_in: 7200 });

/** Every request sent to 42: its URL, when, and the token it carried. */
interface Sent {
  url: string;
  at: number;
  bearer: string | null;
}
let sent: Sent[];
/** Answers of the API calls, in order; the last one repeats. Tokens are answered apart. */
let answers: Array<() => Response | Promise<Response>>;
let tokens: Array<() => Response>;

const realSetTimeout = setTimeout;
/**
 * Under fake timers: runs the waits between two requests until `pending`
 * settles. A timer fires at its own time whatever the step, so the time of
 * each request is exact.
 */
async function settle<T>(pending: Promise<T>): Promise<T> {
  let settled = false;
  const done = () => {
    settled = true;
  };
  pending.then(done, done);
  while (!settled) {
    await vi.advanceTimersByTimeAsync(275);
    await new Promise((resolve) => realSetTimeout(resolve, 0));
  }
  return pending;
}

const get = (env: unknown, path = "/v2/campus"): Promise<FtResult> =>
  settle(ftGet(env as never, LOGIN, path));

const apiCalls = () => sent.filter((s) => s.url !== TOKEN_URL);
const tokenCalls = () => sent.filter((s) => s.url === TOKEN_URL);

beforeEach(() => {
  resetFtApi();
  vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "Date"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  sent = [];
  answers = [() => json([])];
  tokens = [() => tokenRes()];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sent.push({
        url: String(url),
        at: Date.now(),
        bearer: headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
      });
      const queue = String(url) === TOKEN_URL ? tokens : answers;
      return (queue.length > 1 ? queue.shift()! : queue[0])();
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ftGet without the 42 application", () => {
  for (const vars of [{}, { FT_CLIENT_ID: APP.FT_CLIENT_ID }, { FT_CLIENT_SECRET: APP.FT_CLIENT_SECRET }]) {
    it(`answers "unconfigured" with ${Object.keys(vars).join(", ") || "neither variable"}: no request, nothing counted`, async () => {
      const { env, d1 } = makeEnv({ vars });
      expect(await get(env)).toEqual({ ok: false, reason: "unconfigured" });
      expect(sent).toEqual([]);
      expect(d1.prepared).toEqual([]);
    });
  }
});

describe("ftGet pacing", () => {
  it("asks for one token, then sends it with every call", async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [() => json([{ id: 48 }])];
    expect(await get(env)).toEqual({ ok: true, data: [{ id: 48 }] });
    expect(await get(env, "/v2/users/alepayen")).toEqual({ ok: true, data: [{ id: 48 }] });
    expect(sent.map((s) => s.url)).toEqual([TOKEN_URL, `${FT_API}/v2/campus`, `${FT_API}/v2/users/alepayen`]);
    expect(sent.map((s) => s.bearer)).toEqual([null, "app-token", "app-token"]);
  });

  it("keeps calls sent at once under 2 a second, the token request included", async () => {
    const { env } = makeEnv({ vars: APP });
    const results = await settle(
      Promise.all(["/v2/a", "/v2/b", "/v2/c", "/v2/d", "/v2/e"].map((path) => ftGet(env, LOGIN, path))),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    // one token for the five, not one each
    expect(tokenCalls()).toHaveLength(1);
    expect(sent).toHaveLength(6);
    const times = sent.map((s) => s.at).sort((a, b) => a - b);
    for (let i = 1; i < times.length; i++) {
      expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(550);
    }
    // 42's rule itself: never three requests within one second
    for (let i = 2; i < times.length; i++) {
      expect(times[i] - times[i - 2]).toBeGreaterThan(1000);
    }
  });

  it("does not wait when the last request is old enough", async () => {
    const { env } = makeEnv({ vars: APP });
    await get(env);
    vi.setSystemTime(Date.now() + 5_000);
    const before = Date.now();
    await get(env);
    expect(sent.at(-1)!.at - before).toBeLessThan(100);
  });
});

describe("ftGet after a 401", () => {
  it("asks for a new token once and tries again with it", async () => {
    const { env } = makeEnv({ vars: APP });
    tokens = [() => tokenRes("revoked-token"), () => tokenRes("new-token")];
    answers = [() => json({ error: "invalid_token" }, 401), () => json([{ id: 1 }])];
    expect(await get(env)).toEqual({ ok: true, data: [{ id: 1 }] });
    expect(sent.map((s) => [s.url === TOKEN_URL ? "token" : "call", s.bearer])).toEqual([
      ["token", null],
      ["call", "revoked-token"],
      ["token", null],
      ["call", "new-token"],
    ]);
    // the new token is the one kept
    await get(env);
    expect(tokenCalls()).toHaveLength(2);
    expect(sent.at(-1)!.bearer).toBe("new-token");
  });

  it("gives up after that one retry: a second 401 is upstream, not a loop", async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [() => json({ error: "invalid_token" }, 401)];
    expect(await get(env)).toEqual({ ok: false, reason: "upstream" });
    expect(tokenCalls()).toHaveLength(2);
    expect(apiCalls()).toHaveLength(2);
  });
});

describe("ftGet after a 429", () => {
  it("pauses every call for the Retry-After 42 gave, then asks again", async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [() => json({}, 429, { "Retry-After": "30" }), () => json([])];
    expect(await get(env)).toEqual({ ok: false, reason: "quota" });
    expect(apiCalls()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 29_000);
    expect(await get(env, "/v2/other")).toEqual({ ok: false, reason: "quota" });
    expect(apiCalls()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 2_000);
    expect((await get(env)).ok).toBe(true);
    expect(apiCalls()).toHaveLength(2);
  });

  it("pauses ten minutes when 42 gives no Retry-After", async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [() => json({}, 429), () => json([])];
    expect(await get(env)).toEqual({ ok: false, reason: "quota" });

    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect(await get(env)).toEqual({ ok: false, reason: "quota" });
    expect(apiCalls()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 61_000);
    expect((await get(env)).ok).toBe(true);
    expect(apiCalls()).toHaveLength(2);
  });

  it("reads a Retry-After that is not a number of seconds as none", async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [() => json({}, 429, { "Retry-After": "Mon, 23 Nov 2026 11:00:00 GMT" }), () => json([])];
    await get(env);
    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect(await get(env)).toEqual({ ok: false, reason: "quota" });
    expect(apiCalls()).toHaveLength(1);
  });

  it("is quota too when the token request itself gets the 429", async () => {
    const { env } = makeEnv({ vars: APP });
    tokens = [() => json({}, 429, { "Retry-After": "30" }), () => tokenRes()];
    expect(await get(env)).toEqual({ ok: false, reason: "quota" });
    expect(await get(env)).toEqual({ ok: false, reason: "quota" });
    expect(sent.map((s) => s.url)).toEqual([TOKEN_URL]);
    vi.setSystemTime(Date.now() + 31_000);
    expect((await get(env)).ok).toBe(true);
  });
});

describe("ftGet when the hourly counter reaches 0", () => {
  it("still answers that call, then pauses the next ones ten minutes", async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [() => json([{ id: 7 }], 200, { "x-hourly-ratelimit-remaining": "0" }), () => json([])];
    expect(await get(env)).toEqual({ ok: true, data: [{ id: 7 }] });

    expect(await get(env)).toEqual({ ok: false, reason: "quota" });
    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect(await get(env)).toEqual({ ok: false, reason: "quota" });
    expect(apiCalls()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 61_000);
    expect((await get(env)).ok).toBe(true);
  });

  it("does not pause while the counter is above 0", async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [() => json([], 200, { "x-hourly-ratelimit-remaining": "1" })];
    await get(env);
    expect((await get(env)).ok).toBe(true);
    expect(apiCalls()).toHaveLength(2);
  });
});

describe("ftGet when 42 does not answer", () => {
  it('answers "upstream" for a network error, without throwing', async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [
      () => {
        throw new TypeError("Network connection lost.");
      },
    ];
    expect(await get(env)).toEqual({ ok: false, reason: "upstream" });
    // no pause: the next call is tried
    answers = [() => json([])];
    expect((await get(env)).ok).toBe(true);
  });

  it('answers "upstream" when the token request fails on the network', async () => {
    const { env } = makeEnv({ vars: APP });
    tokens = [
      () => {
        throw new TypeError("Network connection lost.");
      },
      () => tokenRes(),
    ];
    expect(await get(env)).toEqual({ ok: false, reason: "upstream" });
    expect(apiCalls()).toHaveLength(0);
    // a network error is not a refusal: the next call asks for a token again
    expect((await get(env)).ok).toBe(true);
  });

  it('answers "upstream" for a timeout, an error status and a body that is not JSON', async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [
      () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
      () => json({}, 500),
      () => new Response("<html>challenge</html>", { status: 200 }),
    ];
    for (let i = 0; i < 3; i++) {
      expect(await get(env)).toEqual({ ok: false, reason: "upstream" });
    }
    expect(apiCalls()).toHaveLength(3);
  });

  it('answers "not_found" for a 404', async () => {
    const { env } = makeEnv({ vars: APP });
    answers = [() => json({}, 404)];
    expect(await get(env, "/v2/users/nobody")).toEqual({ ok: false, reason: "not_found" });
  });

  it("never logs the student's login with a failed path", async () => {
    const { env } = makeEnv({ vars: APP });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    answers = [() => json({}, 500)];
    await get(env, "/v2/users/alepayen/locations_stats?begin_at=2026-01-01");
    const line = String(error.mock.calls.at(-1)?.[0]);
    expect(line).toContain("/v2/users/:user/locations_stats");
    expect(line).not.toContain("alepayen");
  });
});
