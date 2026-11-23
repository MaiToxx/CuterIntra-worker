import { Env } from "../types";
import { ftGet, type FtResult } from "../ft-api";
import { authenticate, recordLoader, type RecordSource } from "../sessions";
import { rateLimited, tooManyRes } from "../rate-limit";
import { errorRes, hashLogin, jsonRes, methodNotAllowedRes, unauthorizedRes } from "../utils";
import { spendEventRead } from "../ft-budget";
import { safeImageUrl } from "./coalitions";

/**
 * GET /api/v1/private/events/attendees?login=<hash>&user=<login>&event=<id>
 *
 * Who is registered to an event, read with the worker's 42 application:
 * {"attendees": [{"login", "name", "imageUrl"}], "more": bool}, by login.
 * `more` says the event has more people than MAX_PAGES pages hold.
 *
 * This names other students, which the other 42 routes of this worker never
 * do (42's terms, article 6). What keeps it an event's guest list and not a
 * directory:
 * - a signed-in student only, and only for an event that has not been over
 *   for more than a day: an old event answers 404;
 * - three fields per person. 42 sends the e-mail address, the phone field,
 *   the wallet and the seat with each one: none of them leaves this function;
 * - nothing is stored. The list stays in isolate memory for ten minutes, so
 *   that a campus opening the same event costs 42 one read;
 * - an event of one of your own campuses only (`user` is your login, checked
 *   against the session; your campuses are read from 42 and kept six hours).
 *   Another campus's event answers 403;
 * - twenty events an hour per login at most (src/ft-budget.ts), on top of the
 *   hourly cap on calls to 42. An unknown event and an event that is over are
 *   remembered like a list, so asking again costs 42 nothing.
 *
 * Builds 1.22.0 and 1.22.1 of the extension do not send `user`: until
 * USER_REQUIRED_FROM a request without it is answered without the campus
 * check, after that date it is refused (400).
 *
 * Cost: one request per 100 registered, per event, per ten minutes, plus one
 * per login every six hours for its campuses.
 */

const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 100;
const PAGE_SIZE = 100;
const MAX_PAGES = 3;
/** An event stays readable this long after its end. */
const AFTER_END_MS = 24 * 60 * 60_000;

export interface Attendee {
  login: string;
  name: string;
  imageUrl: string | null;
}
type Listing = { attendees: Attendee[]; more: boolean };
/** What is remembered for an event: its list and campuses, or why there is none. */
type Entry = { listing: Listing; campusIds: number[] } | "over" | "unknown";

/** Requests without `user` (extension 1.22.0 and 1.22.1) are refused from this date. */
export const USER_REQUIRED_FROM = Date.parse("2026-12-07T00:00:00Z");
const CAMPUS_CACHE_MS = 6 * 60 * 60_000;
const CAMPUS_CACHE_MAX = 500;

const cache = new Map<string, { at: number; value: Entry }>();
const campuses = new Map<string, { at: number; value: number[] }>();

function remember<T>(map: Map<string, { at: number; value: T }>, key: string, value: T, max: number): void {
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, { at: Date.now(), value });
}

/** For the tests. */
export function resetEventAttendeesCache(): void {
  cache.clear();
  campuses.clear();
}

function failure(res: Extract<FtResult, { ok: false }>): Response {
  if (res.reason === "quota") {
    return errorRes("rate_limited", "The 42 API quota is spent, try again later", 429, {
      "Retry-After": "600",
    });
  }
  return errorRes("server_error", "The 42 API did not answer", 502);
}

const objects = (data: unknown): Record<string, unknown>[] =>
  Array.isArray(data) ? data.filter((x) => x && typeof x === "object") : [];

/** The three public fields of one registration; null for a row without a usable login. */
export function parseAttendee(row: Record<string, unknown>): Attendee | null {
  const user = row.user as Record<string, unknown> | null | undefined;
  if (!user || typeof user !== "object") return null;
  const login = typeof user.login === "string" ? user.login.toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9_.-]{1,63}$/.test(login)) return null;
  const name = [user.usual_full_name, user.displayname].find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  const image = user.image as { link?: unknown; versions?: { small?: unknown } } | null | undefined;
  return {
    login,
    name: (name ?? login).trim().slice(0, 80),
    imageUrl: safeImageUrl(image?.versions?.small) ?? safeImageUrl(image?.link),
  };
}



/** The ids in `v` that are positive integers. */
const ids = (v: unknown): number[] | null =>
  Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x) && x > 0) : null;

/**
 * Whether the event ended more than a day ago. A date that cannot be read
 * counts as over: this route must not answer for an event it cannot place.
 */
function isOver(event: Record<string, unknown> | undefined, now: number): boolean {
  const end = Date.parse(String(event?.end_at ?? event?.begin_at ?? ""));
  return !Number.isFinite(end) || now - end > AFTER_END_MS;
}

async function readEvent(env: Env, who: string, event: string): Promise<Entry | Response> {
  const byLogin = new Map<string, Attendee>();
  let more = false;
  let campusIds: number[] | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await ftGet(
      env,
      who,
      `/v2/events/${event}/events_users?page[size]=${PAGE_SIZE}&page[number]=${page}`,
    );
    if (!res.ok) return res.reason === "not_found" ? "unknown" : failure(res);
    const rows = objects(res.data);
    if (page === 1 && rows.length > 0) {
      const info = rows[0].event as Record<string, unknown> | undefined;
      if (isOver(info, Date.now())) return "over";
      campusIds = ids(info?.campus_ids);
    }
    for (const row of rows) {
      const attendee = parseAttendee(row);
      if (attendee) byLogin.set(attendee.login, attendee);
    }
    if (rows.length < PAGE_SIZE) break;
    more = page === MAX_PAGES;
  }
  if (byLogin.size > 0 && !campusIds) {
    // The registrations did not carry the event's campuses: ask the event.
    const res = await ftGet(env, who, `/v2/events/${event}`);
    if (!res.ok) return res.reason === "not_found" ? "unknown" : failure(res);
    campusIds = ids((res.data as Record<string, unknown> | null)?.campus_ids) ?? [];
  }
  return {
    listing: {
      attendees: [...byLogin.values()].sort((a, b) => a.login.localeCompare(b.login)),
      more,
    },
    campusIds: campusIds ?? [],
  };
}

/** The campuses `user` belongs to, kept six hours per login. */
async function campusesOf(env: Env, who: string, user: string): Promise<number[] | Response> {
  const hit = campuses.get(who);
  if (hit && Date.now() - hit.at < CAMPUS_CACHE_MS) return hit.value;
  const res = await ftGet(env, who, `/v2/users/${encodeURIComponent(user)}/campus_users`);
  if (!res.ok) return failure(res);
  const value = objects(res.data)
    .map((c) => Number(c.campus_id))
    .filter((id) => Number.isInteger(id) && id > 0);
  remember(campuses, who, value, CAMPUS_CACHE_MAX);
  return value;
}

export async function handleEventAttendees(
  request: Request,
  env: Env,
  loginParam: string,
  source: RecordSource,
): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowedRes();
  const session = await authenticate(request, env, loginParam, recordLoader(source));
  if (!session) return unauthorizedRes();

  const params = new URL(request.url).searchParams;
  const event = params.get("event") ?? "";
  if (!/^[1-9]\d{0,9}$/.test(event)) return errorRes("bad_request", "Invalid event", 400);

  // Your own login, so that the event can be checked against your campuses.
  const user = (params.get("user") ?? "").trim().toLowerCase();
  if (user) {
    if (!/^[a-z0-9][a-z0-9_.-]{1,63}$/.test(user)) return errorRes("bad_request", "Invalid user", 400);
    if ((await hashLogin(user)) !== loginParam) {
      return errorRes("unauthorized", "user must be your own login", 403);
    }
  } else if (Date.now() >= USER_REQUIRED_FROM) {
    return errorRes("bad_request", "user is required", 400);
  }

  let entry = cache.get(event);
  if (!entry || Date.now() - entry.at >= CACHE_MS) {
    // Only a request that calls 42 spends the limits.
    if (await rateLimited(env, "write", loginParam)) return tooManyRes();
    if (!(await spendEventRead(env, loginParam))) return tooManyRes();
    const value = await readEvent(env, loginParam, event);
    if (value instanceof Response) return value;
    cache.delete(event);
    remember(cache, event, value, CACHE_MAX);
    entry = cache.get(event)!;
  }
  if (entry.value === "unknown") return errorRes("not_found", "Unknown event", 404);
  if (entry.value === "over") return errorRes("not_found", "This event is over", 404);

  const { listing, campusIds } = entry.value;
  // A list that names somebody is only for a student of one of the event's campuses.
  if (user && listing.attendees.length > 0) {
    const mine = await campusesOf(env, loginParam, user);
    if (mine instanceof Response) return mine;
    if (!campusIds.some((id) => mine.includes(id))) {
      return errorRes("unauthorized", "This event is not on your campus", 403);
    }
  }
  return jsonRes(listing);
}
