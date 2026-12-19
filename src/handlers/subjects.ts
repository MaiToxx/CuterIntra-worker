import { Env } from "../types";
import {
  FETCH_DEADLINES,
  fetchAllowed,
  jsonRes,
  methodNotAllowedRes,
  readBodyCapped,
  readJsonBody,
} from "../utils";
import { budgetRes, spendD1Write } from "../budget";
import { rateLimited, tooManyRes } from "../rate-limit";
import { recordLoader, requireSession, type RecordSource } from "../sessions";

/**
 * Hosts a subject link can be on. tracker.ts reports the `href` of the first
 * PDF attachment of a projects.intra.42.fr page (normalised to origin +
 * pathname by fingerprint.ts): an absolute link to the Intra CDN, or a relative
 * one, which resolves on projects.intra.42.fr. The worker fetches the URL, so
 * any other host would let a signed-in user make it download anything.
 */
const SUBJECT_HOSTS = new Set(["cdn.intra.42.fr", "projects.intra.42.fr"]);

/** Project slugs are short lowercase words joined by - or _. */
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;

/**
 * The extension reports one subject per request, and each new link can mean
 * a PDF download of up to 16 MB: one item, not five.
 */
const MAX_REPORT_ITEMS = 1;
/** A report is a slug and a URL: a few hundred bytes. */
const MAX_REPORT_BYTES = 4 * 1024;
/**
 * Every extension build asks for one slug (tracker.ts); a few leave room, and
 * all of them are read with one query. It took 20, at two sequential queries
 * each, on a route with no rate limit.
 */
const MAX_STATE_SLUGS = 5;

/**
 * Subject PDFs weigh a few MB. The dates sit in the Info dictionary, usually
 * near the end of the file, so the body is read whole or not at all.
 */
const PDF_MAX_BYTES = 16 * 1024 * 1024;

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

function isAllowedSubjectUrl(u: URL): boolean {
  if (u.protocol !== "https:") return false;
  if (u.username || u.password || u.port) return false;
  return SUBJECT_HOSTS.has(u.hostname);
}

/**
 * The URL as it is stored and fetched (origin + pathname, like the extension
 * reports it), or null when it is not a PDF on a subject host.
 */
export function normalizeSubjectUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (!isAllowedSubjectUrl(u)) return null;
  if (!/\.pdf$/i.test(u.pathname)) return null;
  return `${u.origin}${u.pathname}`;
}

function parseSubjectIdFromUrl(url: string): string | null {
  return url.match(/\/pdf\/pdf\/(\d+)\//)?.[1] ?? null;
}

function parsePdfDate(raw: string): number | null {
  if (!raw) return null;
  const m = raw.match(/^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/);
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const hour = m[4] ? parseInt(m[4], 10) : 0;
  const minute = m[5] ? parseInt(m[5], 10) : 0;
  const second = m[6] ? parseInt(m[6], 10) : 0;
  let ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset = raw.match(/([+-])(\d{2})'?(\d{2})?'?$/);
  if (offset) {
    const sign = offset[1] === "-" ? -1 : 1;
    const oh = parseInt(offset[2], 10);
    // The minutes are optional (ISO 32000 allows `D:...+02'`): parsing the
    // missing group gave NaN, and the whole date was stored as null.
    const om = offset[3] ? parseInt(offset[3], 10) : 0;
    // An offset no clock has is left out rather than trusted.
    if (oh <= 23 && om <= 59) ms -= sign * (oh * 3600 + om * 60) * 1000;
  }
  return Number.isNaN(ms) ? null : ms;
}

interface PdfMeta {
  createdAt: number | null;
  modifiedAt: number | null;
}

/**
 * The download ran out of time (FETCH_DEADLINES.subjectPdfMs): unlike the
 * other failures, not a fact about the PDF.
 */
const PDF_TIMED_OUT = "timed_out";

/** "%PDF-": how every PDF starts. */
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];

/**
 * The PDF's dates, null when it cannot be read (an error status, a redirect
 * off the subject hosts, over 16 MB, a network error, a body that is not a
 * PDF), or PDF_TIMED_OUT. Dates, even both null, mean the worker downloaded
 * a PDF at that link: the one proof it has that the link exists. A 200 that
 * is not a PDF (a challenge or sign-in page) proves nothing.
 */
async function fetchPdfMetadata(url: string): Promise<PdfMeta | null | typeof PDF_TIMED_OUT> {
  try {
    const res = await fetchAllowed(new URL(url), isAllowedSubjectUrl, FETCH_DEADLINES.subjectPdfMs, {
      headers: { "User-Agent": "better-intra-subject-tracker" },
    });
    if (!res || !res.ok) {
      await res?.body?.cancel().catch(() => {});
      return null;
    }
    const buf = await readBodyCapped(res, PDF_MAX_BYTES);
    if (!buf || !PDF_MAGIC.every((byte, i) => buf[i] === byte)) return null;
    const text = new TextDecoder("iso-8859-1").decode(buf);
    // Bounded: a date is 16 to 23 characters, and an unbounded `\s*` / `[^)]*`
    // made a 16 MB body of "/CreationDate(" repeated take quadratic time
    // (273 KB: 1.6 s). The PDF comes from an Intra host, but a student may
    // be able to put a file there.
    const creationMatch = text.match(/\/CreationDate\s{0,8}\(([^)]{0,64})\)/);
    const modifiedMatch = text.match(/\/ModDate\s{0,8}\(([^)]{0,64})\)/);
    return {
      createdAt: creationMatch ? parsePdfDate(creationMatch[1]) : null,
      modifiedAt: modifiedMatch ? parsePdfDate(modifiedMatch[1]) : null,
    };
  } catch (e) {
    // A DOMException, which is not an Error in every runtime
    return (e as { name?: unknown } | null)?.name === "TimeoutError" ? PDF_TIMED_OUT : null;
  }
}

interface SubjectRow {
  url: string;
  subject_id: string | null;
  created_at: number | null;
  modified_at: number | null;
  last_changed_at: number | null;
}

async function loadSubject(env: Env, slug: string): Promise<SubjectRow | null> {
  return (
    (await env.better_intra_d1
      .prepare(
        "SELECT url, subject_id, created_at, modified_at, last_changed_at FROM subjects WHERE slug = ?",
      )
      .bind(slug)
      .first<SubjectRow>()) ?? null
  );
}

/** The rows of `slugs` (at most MAX_STATE_SLUGS), in one query. */
async function loadSubjects(
  env: Env,
  slugs: string[],
): Promise<Map<string, SubjectRow>> {
  if (slugs.length === 0) return new Map();
  const { results } = await env.better_intra_d1
    .prepare(
      `SELECT slug, url, subject_id, created_at, modified_at, last_changed_at FROM subjects WHERE slug IN (${slugs.map(() => "?").join(", ")})`,
    )
    .bind(...slugs)
    .all<SubjectRow & { slug: string }>();
  return new Map(results.map((row) => [row.slug, row]));
}

/**
 * Who reported what (migrations/0006_subject_reports.sql). The registry is
 * one row per slug shared by every student, and a report used to rewrite it
 * with nothing kept of who sent it.
 */
type ReportKind = "seed" | "pending" | "change";

/** How long a report is kept, and how long a pending link waits for a second login. */
export const REPORT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * New slugs one login may seed in 24 hours. A seed with a link the worker
 * cannot read is still accepted (see below), so without a bound one login
 * could fill the registry with made-up slugs at the rate limit, 14,400 rows a
 * day. A student opens a handful of projects they had never opened in a day;
 * past the cap the report answers "unknown" (no date, like a failed report)
 * and the next student to open that project seeds it.
 */
export const MAX_SEEDS_PER_DAY = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function reportStatement(
  env: Env,
  slug: string,
  loginHash: string,
  kind: ReportKind,
  url: string,
  at: number,
): D1PreparedStatement {
  return env.better_intra_d1
    .prepare(
      "INSERT OR REPLACE INTO subject_reports (slug, login_hash, kind, url, reported_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(slug, loginHash, kind, url, at);
}

/** Rides on every write to subject_reports: the table keeps 30 days. */
function pruneReportsStatement(env: Env, now: number): D1PreparedStatement {
  return env.better_intra_d1
    .prepare("DELETE FROM subject_reports WHERE reported_at < ?")
    .bind(now - REPORT_RETENTION_MS);
}

async function seedsToday(env: Env, loginHash: string, now: number): Promise<number> {
  const row = await env.better_intra_d1
    .prepare(
      "SELECT COUNT(*) AS n FROM subject_reports WHERE login_hash = ? AND kind = 'seed' AND reported_at >= ?",
    )
    .bind(loginHash, now - DAY_MS)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Seeds the slug, unless a concurrent first report seeded it since this one
 * found no row (the PDF download in between takes seconds): false then. A
 * plain INSERT threw on the primary key and that reporter got a 500. The
 * seed is written down with its reporter in the same transaction.
 */
async function insertSubject(
  env: Env,
  slug: string,
  loginHash: string,
  url: string,
  subjectId: string | null,
  createdAt: number | null,
  modifiedAt: number | null,
  now: number,
): Promise<boolean> {
  const db = env.better_intra_d1;
  const [, inserted] = await db.batch([
    reportStatement(env, slug, loginHash, "seed", url, now),
    db
      .prepare(
        "INSERT INTO subjects (slug, url, subject_id, created_at, modified_at, last_changed_at) VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT(slug) DO NOTHING",
      )
      .bind(slug, url, subjectId, createdAt, modifiedAt),
    pruneReportsStatement(env, now),
  ]);
  if ((inserted.meta.changes ?? 0) > 0) return true;
  // Someone else seeded it: this login did not, and must not be counted for it.
  await db
    .prepare("DELETE FROM subject_reports WHERE slug = ? AND login_hash = ? AND kind = 'seed'")
    .bind(slug, loginHash)
    .run();
  return false;
}

/** A report answered from the stored row: same link, or same subject. */
function knownEntry(slug: string, row: SubjectRow) {
  return {
    slug,
    status: "known",
    // The project name came from the `projects` table, which only a 42
    // application ever filled: always null on this deployment. Kept in the
    // answer so its shape does not change.
    name: null,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
    lastChangedAt: row.last_changed_at,
    subjectId: row.subject_id,
  };
}

/**
 * Whether another login reported this same new link for the slug, within the
 * retention: the second, independent report that a link the worker could not
 * download needs before it replaces the registry's.
 */
async function reportedByAnother(
  env: Env,
  slug: string,
  url: string,
  loginHash: string,
  now: number,
): Promise<boolean> {
  const row = await env.better_intra_d1
    .prepare(
      "SELECT 1 AS found FROM subject_reports WHERE slug = ? AND kind = 'pending' AND url = ? AND login_hash <> ? AND reported_at >= ? LIMIT 1",
    )
    .bind(slug, url, loginHash, now - REPORT_RETENTION_MS)
    .first<{ found: number }>();
  return !!row;
}

/** Keeps this login's unconfirmed link for the slug (one per login and slug). */
async function savePendingReport(
  env: Env,
  slug: string,
  loginHash: string,
  url: string,
  now: number,
): Promise<void> {
  await env.better_intra_d1.batch([
    reportStatement(env, slug, loginHash, "pending", url, now),
    pruneReportsStatement(env, now),
  ]);
}

/**
 * Replaces the slug's link, in one transaction with its trace: the reporter,
 * and the logins whose pending report of the same link it confirms, become
 * 'change' rows, and every pending report of the slug goes (they were about
 * the link that has just been replaced; kept, a stale one could later confirm
 * a single login's report back to an old link). Only while the row still
 * holds `fromUrl`: a concurrent report that changed it first is not
 * overwritten, and then nothing is recorded unless it wrote this same link.
 */
async function applyChange(
  env: Env,
  slug: string,
  loginHash: string,
  fromUrl: string,
  url: string,
  subjectId: string | null,
  createdAt: number | null,
  modifiedAt: number | null,
  at: number,
): Promise<void> {
  const db = env.better_intra_d1;
  const applied = "EXISTS (SELECT 1 FROM subjects WHERE slug = ?1 AND url = ?2)";
  await db.batch([
    db
      .prepare(
        "UPDATE subjects SET url = ?, subject_id = ?, created_at = ?, modified_at = ?, last_changed_at = ? WHERE slug = ? AND url = ?",
      )
      .bind(url, subjectId, createdAt, modifiedAt, at, slug, fromUrl),
    db
      .prepare(
        `INSERT OR REPLACE INTO subject_reports (slug, login_hash, kind, url, reported_at) SELECT slug, login_hash, 'change', url, reported_at FROM subject_reports WHERE slug = ?1 AND kind = 'pending' AND url = ?2 AND ${applied}`,
      )
      .bind(slug, url),
    db
      .prepare(
        `INSERT OR REPLACE INTO subject_reports (slug, login_hash, kind, url, reported_at) SELECT ?1, ?3, 'change', ?2, ?4 WHERE ${applied}`,
      )
      .bind(slug, url, loginHash, at),
    db
      .prepare(`DELETE FROM subject_reports WHERE slug = ?1 AND kind = 'pending' AND ${applied}`)
      .bind(slug, url),
    pruneReportsStatement(env, at),
  ]);
}

export async function handleSubjectsReport(
  request: Request,
  env: Env,
  loginParam: string,
  source: RecordSource,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowedRes();

  const denied = await requireSession(request, env, loginParam, recordLoader(source));
  if (denied) return denied;

  // The only route that wrote shared data without a limit: a signed-in loop
  // could fill the registry, flash "Subject updated" to everyone and make the
  // worker download PDFs without end. Same bucket as the other writes.
  if (await rateLimited(env, "write", loginParam)) return tooManyRes();

  const parsed = await readJsonBody<{ items?: any[] }>(request, MAX_REPORT_BYTES, "Report too large");
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const items = Array.isArray(body?.items)
    ? body.items.slice(0, MAX_REPORT_ITEMS)
    : [];

  const now = Date.now();
  const results: any[] = [];

  for (const item of items) {
    const slug = typeof item?.slug === "string" ? item.slug.trim() : "";
    if (!slug || typeof item?.url !== "string" || !item.url.trim()) {
      results.push({ slug, status: "unknown", reason: "missing_slug_or_url" });
      continue;
    }

    // Checked before any D1 or network work: the registry is shared by every
    // user, and the URL is fetched by the worker.
    if (!isValidSlug(slug)) {
      results.push({
        slug: slug.slice(0, 100),
        status: "unknown",
        reason: "invalid_slug",
      });
      continue;
    }
    const url = normalizeSubjectUrl(item.url.trim());
    if (!url) {
      results.push({ slug, status: "unknown", reason: "invalid_url" });
      continue;
    }

    const subjectId = parseSubjectIdFromUrl(url);

    const current = await loadSubject(env, slug);
    if (!current) {
      // Before the download: a login past its day's seeds costs one query.
      if ((await seedsToday(env, loginParam, now)) >= MAX_SEEDS_PER_DAY) {
        results.push({ slug, status: "unknown", reason: "seed_limit" });
        continue;
      }
      // Seed: read the PDF metadata once.
      const meta = await fetchPdfMetadata(url);
      if (meta === PDF_TIMED_OUT) {
        // Not seeded: a row with null dates is never read again while the
        // link stays, so a slow CDN would take the dates from everyone for
        // good. The next reporter tries again (every build handles
        // "unknown": no date, like a failed report). A PDF that cannot be
        // read at all still seeds with null dates, so its changes are seen:
        // 42's CDN may refuse the worker for good, and the tracker must
        // not stop with it. A made-up link seeded this way shows no date to
        // anyone, and the first student whose page has another link reports
        // it as a change, under the rules below.
        results.push({ slug, status: "unknown", reason: "pdf_unavailable" });
        continue;
      }
      // A D1-only write: counted in the day's budget (src/budget.ts), after
      // the download so that a PDF that was not read spends nothing.
      if (!(await spendD1Write(env, loginParam))) return budgetRes();
      const seeded = await insertSubject(
        env,
        slug,
        loginParam,
        url,
        subjectId,
        meta?.createdAt ?? null,
        meta?.modifiedAt ?? null,
        now,
      );
      if (!seeded) {
        const winner = await loadSubject(env, slug);
        if (winner) {
          results.push(knownEntry(slug, winner));
          continue;
        }
      }
      results.push({
        slug,
        status: "first",
        name: null,
        createdAt: meta?.createdAt ?? null,
        modifiedAt: meta?.modifiedAt ?? null,
        lastChangedAt: null,
        subjectId,
      });
      continue;
    }

    // Same link, or another file of the same subject (the language versions
    // of one PDF share its id): no refetch, the saved metadata. The extension
    // reports a change only when the id differs (tracker.ts); students on two
    // languages used to flip the link, and every flip was a download and a
    // "Subject updated" for everyone.
    const sameSubject =
      !!subjectId && !!current.subject_id && String(current.subject_id) === subjectId;
    if (current.url === url || sameSubject) {
      results.push(knownEntry(slug, current));
      continue;
    }

    // New link. A change is what every tracker user is told about ("Subject
    // updated"), so one student's word is not enough for it, whatever the
    // worker can download: a readable PDF only proves that the link exists,
    // not that it is this project's subject, and one student could flip a
    // subject to another project's PDF at once (2026-12-19 audit; before it,
    // a made-up link did the same, then only unreadable links waited). The
    // link waits as this login's pending report, with nothing downloaded,
    // and replaces the registry's once a second login has reported the
    // same one: the tracker still works without the CDN, at the pace of two
    // students opening the project.
    if (!(await reportedByAnother(env, slug, url, loginParam, now))) {
      if (!(await spendD1Write(env, loginParam))) return budgetRes();
      await savePendingReport(env, slug, loginParam, url, now);
      // The registry as it stands, which every build reads as "no change":
      // until the link is confirmed the reporter sees the previous date, like
      // everyone else. `pending` says the report was kept.
      results.push({ ...knownEntry(slug, current), pending: true });
      continue;
    }
    // Two logins agree: read the dates (null when 42's CDN refuses the
    // worker, the change is recorded without them).
    const fetched = await fetchPdfMetadata(url);
    const meta = fetched === PDF_TIMED_OUT ? null : fetched;
    if (!(await spendD1Write(env, loginParam))) return budgetRes();
    await applyChange(
      env,
      slug,
      loginParam,
      current.url,
      url,
      subjectId,
      meta?.createdAt ?? null,
      meta?.modifiedAt ?? null,
      now,
    );
    // Read back: a concurrent report may have changed the row first.
    const stored = await loadSubject(env, slug);
    if (!stored || stored.url !== url) {
      // To another link than this one: its answer stands.
      results.push(knownEntry(slug, stored ?? current));
      continue;
    }
    results.push({
      slug,
      status: "changed",
      name: null,
      createdAt: stored.created_at,
      modifiedAt: stored.modified_at,
      lastChangedAt: stored.last_changed_at,
      from: {
        subjectId: current.subject_id,
        modifiedAt: current.modified_at,
      },
      to: { subjectId: stored.subject_id, modifiedAt: stored.modified_at },
    });
  }

  return jsonRes({ subjects: results });
}

export async function handleSubjectsState(
  request: Request,
  env: Env,
  loginParam: string,
  source: RecordSource,
): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowedRes();

  const denied = await requireSession(request, env, loginParam, recordLoader(source));
  if (denied) return denied;

  const raw = new URL(request.url).searchParams.get("slugs") ?? "";
  const slugs = [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(isValidSlug),
    ),
  ].slice(0, MAX_STATE_SLUGS);

  const rows = await loadSubjects(env, slugs);
  const results = slugs.map((slug) => {
    const row = rows.get(slug);
    return {
      slug,
      tracked: !!row,
      name: null,
      subjectId: row?.subject_id ?? null,
      createdAt: row?.created_at ?? null,
      modifiedAt: row?.modified_at ?? null,
      lastChangedAt: row?.last_changed_at ?? null,
    };
  });

  return jsonRes({ subjects: results });
}
