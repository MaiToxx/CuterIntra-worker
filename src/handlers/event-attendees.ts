import { Env } from "../types";
import { ftGet, type FtResult } from "../ft-api";
import { authenticate, recordLoader, type RecordSource } from "../sessions";
import { rateLimited, tooManyRes } from "../rate-limit";
import { errorRes, jsonRes, methodNotAllowedRes, unauthorizedRes } from "../utils";
import { safeImageUrl } from "./coalitions";

/**
 * GET /api/v1/private/events/attendees?login=<hash>&event=<id>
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
 *   that a campus opening the same event costs 42 one read.
 *
 * Cost: one request per 100 registered, per event, per ten minutes.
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

const cache = new Map<string, { at: number; value: Listing | null }>();

/** For the tests. */
export function resetEventAttendeesCache(): void {
  cache.clear();
}

function failure(res: Extract<FtResult, { ok: false }>): Response {
  if (res.reason === "quota") {
    return errorRes("rate_limited", "The 42 API quota is spent, try again later", 429, {
      "Retry-After": "600",
    });
  }
  if (res.reason === "not_found") return errorRes("not_found", "Unknown event", 404);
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

/** Whether the event these rows belong to ended more than a day ago. */
function isOver(rows: Record<string, unknown>[], now: number): boolean {
  const event = rows[0]?.event as { end_at?: unknown; begin_at?: unknown } | undefined;
  const end = Date.parse(String(event?.end_at ?? event?.begin_at ?? ""));
  return Number.isFinite(end) && now - end > AFTER_END_MS;
}

async function readAttendees(env: Env, event: string): Promise<Listing | null | Response> {
  const byLogin = new Map<string, Attendee>();
  let more = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await ftGet(
      env,
      `/v2/events/${event}/events_users?page[size]=${PAGE_SIZE}&page[number]=${page}`,
    );
    if (!res.ok) return failure(res);
    const rows = objects(res.data);
    if (page === 1 && isOver(rows, Date.now())) return null;
    for (const row of rows) {
      const attendee = parseAttendee(row);
      if (attendee) byLogin.set(attendee.login, attendee);
    }
    if (rows.length < PAGE_SIZE) break;
    more = page === MAX_PAGES;
  }
  return {
    attendees: [...byLogin.values()].sort((a, b) => a.login.localeCompare(b.login)),
    more,
  };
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

  const event = new URL(request.url).searchParams.get("event") ?? "";
  if (!/^[1-9]\d{0,9}$/.test(event)) return errorRes("bad_request", "Invalid event", 400);

  const over = () => errorRes("not_found", "This event is over", 404);
  const hit = cache.get(event);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    return hit.value ? jsonRes(hit.value) : over();
  }
  // Only a request that calls 42 spends the write budget.
  if (await rateLimited(env, "write", loginParam)) return tooManyRes();

  const value = await readAttendees(env, event);
  if (value instanceof Response) return value;
  cache.delete(event);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(event, { at: Date.now(), value });
  return value ? jsonRes(value) : over();
}
