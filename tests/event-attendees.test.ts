import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../src/index";
import { resetFtApi } from "../src/ft-api";
import { parseAttendee, resetEventAttendeesCache, USER_REQUIRED_FROM } from "../src/handlers/event-attendees";
import { HOURLY_EVENTS_PER_LOGIN, utcHour } from "../src/ft-budget";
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
  event: { id: 45935, name: "Talk", campus_ids: [48], end_at: new Date(Date.now() + endsInMs).toISOString() },
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  // A date before USER_REQUIRED_FROM, moving with the real clock: the requests
  // without `user` below are what builds 1.22.0 and 1.22.1 send.
  vi.useFakeTimers({ now: Date.parse("2026-11-23T10:00:00Z"), toFake: ["Date"], shouldAdvanceTime: true });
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

describe("an event of your own campus only", () => {
  const campusUsers = (...campusIds: number[]) =>
    json(campusIds.map((campus_id, i) => ({ id: i, campus_id, is_primary: i === 0 })));
  const mine = (env: unknown, event = "45935", user = "alepayen") =>
    worker.fetch(
      new Request(`https://w.test/api/v1/private/events/attendees?login=${LOGIN}&user=${user}&event=${event}`, {
        headers: auth,
      }),
      env as never,
    );

  it("answers the list when the event is on one of your campuses, your campuses read once", async () => {
    fetchMock
      .mockResolvedValueOnce(tokenRes())
      .mockResolvedValueOnce(json([row("bob")]))
      .mockResolvedValueOnce(campusUsers(1, 48));
    const { env } = signedIn();
    expect((await mine(env)).status).toBe(200);
    expect(fetchMock.mock.calls[2][0]).toBe("https://api.intra.42.fr/v2/users/alepayen/campus_users");
    expect((await mine(env)).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refuses another campus's event (403) without a name in the answer", async () => {
    fetchMock
      .mockResolvedValueOnce(tokenRes())
      .mockResolvedValueOnce(json([row("bob")]))
      .mockResolvedValueOnce(campusUsers(1));
    const { env } = signedIn();
    const res = await mine(env);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("bob");
  });

  it("asks the event for its campuses when the registrations do not carry them", async () => {
    const bare = { ...row("bob"), event: { id: 45935, end_at: new Date(Date.now() + DAY).toISOString() } };
    fetchMock
      .mockResolvedValueOnce(tokenRes())
      .mockResolvedValueOnce(json([bare]))
      .mockResolvedValueOnce(json({ id: 45935, campus_ids: [48] }))
      .mockResolvedValueOnce(campusUsers(48));
    const { env } = signedIn();
    expect((await mine(env)).status).toBe(200);
    expect(fetchMock.mock.calls[2][0]).toBe("https://api.intra.42.fr/v2/events/45935");
  });

  it("an event with nobody needs no campus read", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json([]));
    const { env } = signedIn();
    expect(await (await mine(env)).json()).toEqual({ attendees: [], more: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses a user that is not the session's login, before calling 42", async () => {
    const { env } = signedIn();
    expect((await mine(env, "45935", "bob")).status).toBe(403);
    expect((await mine(env, "45935", "..%2Fx")).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("without user: answered until USER_REQUIRED_FROM, refused after", async () => {
    vi.useFakeTimers({ now: USER_REQUIRED_FROM - 60_000, toFake: ["Date"] });
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json([row("bob")]));
    const { env } = signedIn();
    expect((await attendees(env)).status).toBe(200);
    vi.setSystemTime(USER_REQUIRED_FROM);
    expect((await attendees(env)).status).toBe(400);
    vi.useRealTimers();
  });
});

describe("what one login can cost 42", () => {
  it("an unknown event is remembered: asking again calls nothing", async () => {
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(new Response("", { status: 404 }));
    const { env } = signedIn();
    expect((await attendees(env, "999")).status).toBe(404);
    expect((await attendees(env, "999")).status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("an event whose date cannot be read is treated as over", async () => {
    const undated = { ...row("bob"), event: { id: 45935, campus_ids: [48] } };
    fetchMock.mockResolvedValueOnce(tokenRes()).mockResolvedValueOnce(json([undated]));
    const { env } = signedIn();
    const res = await attendees(env);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("bob");
  });

  it("twenty events an hour per login, then 429 without a call", async () => {
    const { env, d1 } = signedIn();
    d1.raw
      .prepare("INSERT INTO ft_call_budget (hour, login_hash, n) VALUES (?, ?, ?)")
      .run(utcHour(Date.now()), `${LOGIN}:ev`, HOURLY_EVENTS_PER_LOGIN);
    expect((await attendees(env)).status).toBe(429);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
