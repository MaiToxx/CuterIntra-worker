-- Who reported what to the subject tracker (src/handlers/subjects.ts). The
-- registry (`subjects`) is shared by every student, and any signed-in student
-- could rewrite a row with a link that does not exist: everyone was then told
-- "Subject updated", and nothing said who had done it. One row per slug,
-- login and kind:
--   'seed'    the login whose report created the slug's row (counted: a
--             login may seed a bounded number of slugs a day);
--   'pending' a new link the worker could not download as a PDF: it only
--             replaces the registry's link once a second login reports the
--             same one;
--   'change'  the logins whose report replaced the slug's link.
-- reported_at is in milliseconds. Rows older than 30 days are deleted by the
-- next report that writes here.
CREATE TABLE IF NOT EXISTS subject_reports (
  slug TEXT NOT NULL,
  login_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (slug, login_hash, kind)
) WITHOUT ROWID;

-- The day's seeds of one login, without reading the table.
CREATE INDEX IF NOT EXISTS subject_reports_login ON subject_reports (login_hash, kind, reported_at);
