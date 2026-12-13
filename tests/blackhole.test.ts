import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../src/index";
import { resetFtApi } from "../src/ft-api";
import { pickBlackhole, resetBlackholeCache } from "../src/handlers/blackhole";
import { resetRateLimits } from "../src/rate-limit";
import { addSession, makeEnv, tokenHash } from "./helpers/fake-env";

const USER = "alepayen";
const LOGIN = tokenHash(USER);
const SESSION = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const APP = { FT_CLIENT_ID: "u-s4t2ud-" + "a".repeat(64), FT_CLIENT_SECRET: "s-s4t2ud-" + "b".repeat(64) };
const auth = { Authorization: `Bearer ${SESSION}` };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "x-hourly-ratelimit-remaining": "1100" },
  });
const tokenRes = () => json({ access_token: "app-token", expires_in: 7200 });

function signedIn(vars = APP) {
  const made = makeEnv({ vars });
  addSession(made.d1, LOGIN, SESSION);
  return made;
}
const blackhole = (env: unknown, user = USER) =>
  worker.fetch(
    new Request(`https://w.test/api/v1/private/blackhole?login=${LOGIN}&user=${user}`, { headers: auth }),
    env as never,
  );

const CURSUS = [
  { begin_at: "2026-09-01T08:00:00.000Z", blackholed_at: null, cursus: { slug: "c-piscine" } },
  { begin_at: "2026-10-12T08:00:00.000Z", blackholed_at: "2027-06-30T08:00:00.000Z", cursus: { slug: "42cursus" }, user: { login: "x" } },
];

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetFtApi();
  resetBlackholeCache();
  resetRateLimits();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("pickBlackhole", () => {
  it("takes the common core's date, else the cursus started last", () => {
    expect(pickBlackhole(CURSUS)).toBe("2027-06-30T08:00:00.000Z");
    expect(
      pickBlackhole([
        { begin_at: "2027-01-01T00:00:00Z", blackholed_at: "2028-01-01T00:00:00Z", cursus: { slug: "other" } },
        { begin_at: "2026-01-01T00:00:00Z", blackholed_at: "2027-03-01T00:00:00Z", cursus: { slug: "42cursus" } },
      ]),
    ).toBe("2027-03-01T00:00:00.000Z");
    expect(
      pickBlackhole([
        { begin_at: "2026-01-01T00:00:00Z", blackholed_at: "2027-01-01T00:00:00Z", cursus: { slug: "a" } },
        { begin_at: "2026-06-01T00:00:00Z", blackholed_at: "2027-06-01T00:00:00Z", cursus: { slug: "b" } },
      ]),
    ).toBe("2027-06-01T00:00:00.000Z");
  });

  it("answers null without a usable date", () => {
    expect(pickBlackhole([{ blackholed_at: null }, { blackholed_at: "soon" }, null, "x"])).toBeNull();
    expect(pickBlackhole({ error: "x" })).toBeNull();
  });
});

describe("GET /api/v1/private/blackhole", () => {
  it("does not exist without the 42 application", async () => {
    const { env } = signedIn({} as typeof APP);
    expect((await blackhole(env)).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers your date alone, and keeps it in memory", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json(CURSUS));
    const { env } = signedIn();
    const res = await blackhole(env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ blackholedAt: "2027-06-30T08:00:00.000Z" });
    expect(fetchMock.mock.calls[1][0]).toBe(`https://api.intra.42.fr/v2/users/${USER}/cursus_users`);
    await blackhole(env);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("answers null for a student without one", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json([CURSUS[0]]));
    const { env } = signedIn();
    expect(await (await blackhole(env)).json()).toEqual({ blackholedAt: null });
  });

  it("refuses another student, a missing session and other methods, without calling 42", async () => {
    const { env } = signedIn();
    expect((await blackhole(env, "someoneelse")).status).toBe(403);
    const url = `https://w.test/api/v1/private/blackhole?login=${LOGIN}&user=${USER}`;
    expect((await worker.fetch(new Request(url), env as never)).status).toBe(401);
    expect((await worker.fetch(new Request(url, { method: "POST", headers: auth }), env as never)).status).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 429 while the quota is spent", async () => {
    fetchMock
      .mockResolvedValueOnce(tokenRes())
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "60" } }));
    const { env } = signedIn();
    expect((await blackhole(env)).status).toBe(429);
  });
});
