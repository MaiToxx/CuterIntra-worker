import { Env } from "../types";
import { ftGet } from "../ft-api";
import { authenticate, recordLoader, type RecordSource } from "../sessions";
import { rateLimited, tooManyRes } from "../rate-limit";
import { errorRes, hashLogin, jsonRes, methodNotAllowedRes, unauthorizedRes } from "../utils";

/**
 * GET /api/v1/private/blackhole?login=<hash>&user=<login>
 *
 * Your blackhole date, read with the worker's 42 application:
 * {"blackholedAt": "<ISO date>" | null}. A student on the Pace system still
 * has one in the API, but the Intra shows the Pace in its place.
 *
 * Your own login only (42's terms, article 6; and the shared quota). Cost:
 * one request (`/v2/users/<login>/cursus_users`), kept 6 hours per login.
 * Isolate memory only.
 */

const CACHE_MS = 6 * 60 * 60_000;
const CACHE_MAX = 500;
const cache = new Map<string, { at: number; value: string | null }>();

/** For the tests. */
export function resetBlackholeCache(): void {
  cache.clear();
}

/**
 * The blackhole date of the cursus a student is in: among the cursus that
 * have one, the common core ("42cursus") first, else the one started last.
 */
export function pickBlackhole(data: unknown): string | null {
  let best: { core: boolean; begin: number; at: string } | null = null;
  for (const c of Array.isArray(data) ? data : []) {
    if (!c || typeof c !== "object") continue;
    const row = c as Record<string, unknown>;
    const time = typeof row.blackholed_at === "string" ? Date.parse(row.blackholed_at) : NaN;
    if (!Number.isFinite(time)) continue;
    const cursus = row.cursus as { slug?: unknown } | null | undefined;
    const entry = {
      core: cursus?.slug === "42cursus",
      begin: typeof row.begin_at === "string" ? Date.parse(row.begin_at) || 0 : 0,
      at: new Date(time).toISOString(),
    };
    if (!best || (entry.core && !best.core) || (entry.core === best.core && entry.begin > best.begin)) {
      best = entry;
    }
  }
  return best ? best.at : null;
}

export async function handleBlackhole(
  request: Request,
  env: Env,
  loginParam: string,
  source: RecordSource,
): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowedRes();
  const session = await authenticate(request, env, loginParam, recordLoader(source));
  if (!session) return unauthorizedRes();

  const user = (new URL(request.url).searchParams.get("user") ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_.-]{1,63}$/.test(user)) {
    return errorRes("bad_request", "Invalid user", 400);
  }
  if ((await hashLogin(user)) !== loginParam) {
    return errorRes("unauthorized", "Only your own blackhole date is available", 403);
  }

  const hit = cache.get(loginParam);
  if (hit && Date.now() - hit.at < CACHE_MS) return jsonRes({ blackholedAt: hit.value });
  // Only a request that calls 42 spends the write budget.
  if (await rateLimited(env, "write", loginParam)) return tooManyRes();

  const res = await ftGet(env, loginParam, `/v2/users/${encodeURIComponent(user)}/cursus_users`);
  if (!res.ok) {
    if (res.reason === "quota") {
      return errorRes("rate_limited", "The 42 API quota is spent, try again later", 429, {
        "Retry-After": "600",
      });
    }
    if (res.reason === "not_found") return errorRes("not_found", "Unknown login on 42", 404);
    return errorRes("server_error", "The 42 API did not answer", 502);
  }
  const value = pickBlackhole(res.data);
  cache.delete(loginParam);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(loginParam, { at: Date.now(), value });
  return jsonRes({ blackholedAt: value });
}
