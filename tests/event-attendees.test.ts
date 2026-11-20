import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../src/index";
import { resetFtApi } from "../src/ft-api";
import { parseAttendee, resetEventAttendeesCache } from "../src/handlers/event-attendees";
import { resetRateLimits } from "../src/rate-limit";
import { addSession, makeEnv, tokenHash } from "./helpers/fake-env";

const LOGIN = tokenHash("alepayen");
const SESSION = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const APP = { FT_CLIENT_ID: "u-s4t2ud-" + "a".repeat(64), FT_CLIENT_SECRET: "s-s4t2ud-" + "b".repeat(64) };
const auth = { Authorization: `Bearer ${SESSION}` };
const DAY = 24 * 60 * 60_000;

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
const attendees = (env: unknown, event = "45935", headers: Record<string, string> = auth) =>
  worker.fetch(
    new Request(`https://w.test/api/v1/private/events/attendees?login=${LOGIN}&event=${event}`, { headers }),
    env as never,
  );

/** One registration as 42 sends it, private fields included. */
const row = (login: string, endsInMs = DAY, extra: Record<string, unknown> = {}) => ({
  id: 1,
  event_id: 45935,
  user_id: 7,
  user: {
    id: 7,
    email: `${login}@student.42mulhouse.fr`,
    login,
    usual_full_name: `Full ${login}`,
    displayname: `Display ${login}`,
    phone: "hidden",
    wallet: 42,
    correction_point: 3,
    location: "k0r1p2",
    image: {
      link: `https://cdn.intra.42.fr/users/${login}.jpg`,
      versions: { small: `https://cdn.intra.42.fr/users/small_${login}.jpg` },
    },
    ...extra,
  },
  event: { id: 45935, name: "Talk", end_at: new Date(Date.now() + endsInMs).toISOString() },
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetFtApi();
  resetEventAttendeesCache();
  resetRateLimits();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("parseAttendee", () => {
  it("keeps the login, a name and a picture from Intra's CDN, nothing else", () => {
    expect(parseAttendee(row("Bob"))).toEqual({
      login: "bob",
      name: "Full Bob",
      imageUrl: "https://cdn.intra.42.fr/users/small_Bob.jpg",
    });
  });

  it("falls back to the display name, then the login; refuses a picture from elsewhere", () => {
    const noUsual = parseAttendee(row("carol", DAY, { usual_full_name: null }));
    expect(noUsual?.name).toBe("Display carol");
    const bare = parseAttendee(
      row("dave", DAY, { usual_full_name: " ", displayname: null, image: { link: "https://evil.example/x.jpg" } }),
    );
    expect(bare).toEqual({ login: "dave", name: "dave", imageUrl: null });
  });

  it("drops a row without a usable login", () => {
    expect(parseAttendee({ user: null })).toBeNull();
    expect(parseAttendee({ user: { login: "../../v2/me" } })).toBeNull();
    expect(parseAttendee({})).toBeNull();
  });
});

describe("GET /api/v1/private/events/attendees", () => {
  it("does not exist without the 42 application", async () => {
    const { env, d1 } = signedIn({} as typeof APP);
    expect((await attendees(env)).status).toBe(404);
    expect(d1.prepared).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers who is registered, by login, without any private field", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json([row("zoe"), row("bob")]));
    const { env } = signedIn();
    const res = await attendees(env);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      attendees: [
        { login: "bob", name: "Full bob", imageUrl: "https://cdn.intra.42.fr/users/small_bob.jpg" },
        { login: "zoe", name: "Full zoe", imageUrl: "https://cdn.intra.42.fr/users/small_zoe.jpg" },
      ],
      more: false,
    });
    for (const secret of ["@student", "phone", "wallet", "correction_point", "k0r1p2", "user_id"]) {
      expect(text).not.toContain(secret);
    }
    expect(fetchMock.mock.calls[1][0]).toBe(
      "https://api.intra.42.fr/v2/events/45935/events_users?page[size]=100&page[number]=1",
    );

    // kept ten minutes in memory: a second student opening the event costs 42 nothing
    await attendees(env);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reads the next pages of a large event, three at most", async () => {
    const page = (prefix: string) => Array.from({ length: 100 }, (_, i) => row(`${prefix}${i}`));
    fetchMock
      .mockResolvedValueOnce(tokenRes())
      .mockResolvedValueOnce(json(page("a")))
      .mockResolvedValueOnce(json(page("b")))
      .mockResolvedValueOnce(json(page("c")));
    const { env } = signedIn();
    const body = (await (await attendees(env)).json()) as { attendees: unknown[]; more: boolean };
    expect(body.attendees).toHaveLength(300);
    expect(body.more).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3][0]).toContain("page[number]=3");
  });

  it("an event with nobody answers an empty list", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json([]));
    const { env } = signedIn();
    expect(await (await attendees(env)).json()).toEqual({ attendees: [], more: false });
  });

  it("an event over for more than a day answers 404, remembered: this is not a directory", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json([row("bob", -2 * DAY)]));
    const { env } = signedIn();
    const res = await attendees(env);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("bob");
    expect((await attendees(env)).status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("an event that ended this morning is still readable", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json([row("bob", -3 * 60 * 60_000)]));
    const { env } = signedIn();
    expect((await attendees(env)).status).toBe(200);
  });

  it("refuses a missing session and an event id that is not a number, without calling 42", async () => {
    const { env } = signedIn();
    expect((await attendees(env, "45935", {})).status).toBe(401);
    for (const bad of ["", "0", "12a", "1/users", "-4", "12345678901"]) {
      expect((await attendees(env, encodeURIComponent(bad))).status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 404 for an event 42 does not know, 429 while the quota is spent", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(new Response("", { status: 404 }));
    const { env } = signedIn();
    expect((await attendees(env)).status).toBe(404);
    fetchMock.mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "60" } }));
    expect((await attendees(env, "7")).status).toBe(429);
  });
});
