-- Hourly ceiling on calls to the 42 API (src/ft-budget.ts). The worker's 42
-- application has 1,200 requests an hour for every student together, and what
-- protected it lived in isolate memory only: the caches, the pacing and the
-- pause after a 429 are per isolate, and the per-minute rate limits let one
-- login ask for far more than the hour holds. One row per UTC hour (`hour` =
-- hours since the epoch) and key, plus the row '*' counting every call: a
-- call first spends one here and is refused (429) once the login or the
-- application is at its cap. A key is a login hash, or a login hash followed
-- by ':ev' for the events whose guest list that login asked 42 for. D1 has no
-- read replica, so the count is exact wherever the request lands. Rows older
-- than a day are deleted by the first call of each hour.
CREATE TABLE IF NOT EXISTS ft_call_budget (
  hour INTEGER NOT NULL,
  login_hash TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (hour, login_hash)
) WITHOUT ROWID;
