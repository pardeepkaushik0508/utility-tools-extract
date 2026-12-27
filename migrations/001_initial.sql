-- Times are milliseconds since 1970 (UTC), so the application clock is the only clock.
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  config JSON,
  enabled BOOLEAN NOT NULL DEFAULT false,
  -- Status, failure count and cooldown.
  health JSON,
  updated_at BIGINT NOT NULL
);

CREATE TABLE requests (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at BIGINT NOT NULL,
  finished_at BIGINT,
  source_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  outcome TEXT
);
CREATE INDEX requests_at ON requests (at);
CREATE INDEX requests_source_at ON requests (source_id, at);

CREATE TABLE pages (
  key TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  body BYTEA NOT NULL,
  content_hash TEXT NOT NULL,
  fetched_at BIGINT NOT NULL,
  etag TEXT,
  last_modified TEXT
);
CREATE INDEX pages_fetched_at ON pages (fetched_at);

CREATE TABLE records (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  level TEXT NOT NULL,
  complete BOOLEAN NOT NULL,
  ai BOOLEAN NOT NULL,
  -- Last application or fee date, YYYY-MM-DD.
  deadline TEXT,
  fingerprint TEXT NOT NULL,
  listing_fingerprint TEXT NOT NULL,
  -- JSON, not JSONB: key order is part of the API output.
  record JSON NOT NULL,
  changed_at BIGINT NOT NULL,
  seen_at BIGINT NOT NULL,
  checked_at BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX records_seen_at ON records (seen_at);
CREATE INDEX records_deadline ON records (deadline) WHERE deadline IS NOT NULL;

CREATE TABLE jobs (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  category TEXT NOT NULL,
  record_id TEXT,
  reason TEXT NOT NULL,
  priority INTEGER NOT NULL,
  enqueued_at BIGINT NOT NULL,
  not_before BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE ai_results (
  hash TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  facts JSON,
  at BIGINT NOT NULL
);

CREATE TABLE counters (name TEXT PRIMARY KEY, value BIGINT NOT NULL);

-- What was done, how long it took and what went wrong. Rows with an error_code are the error report.
CREATE TABLE history (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at BIGINT NOT NULL,
  operation TEXT NOT NULL,
  source_id TEXT,
  subject TEXT NOT NULL,
  outcome TEXT NOT NULL,
  error_code TEXT,
  duration_ms INTEGER NOT NULL
);
CREATE INDEX history_at ON history (at);
CREATE INDEX history_errors ON history (id) WHERE error_code IS NOT NULL;

CREATE TABLE deliveries (
  id UUID PRIMARY KEY,
  record_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'DELIVERED', 'REJECTED', 'DEAD', 'SUPERSEDED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  next_attempt_at BIGINT NOT NULL,
  finished_at BIGINT,
  result TEXT,
  last_error TEXT
);
-- Only the newest version of a record waits to be sent.
CREATE UNIQUE INDEX deliveries_pending ON deliveries (record_id) WHERE status = 'PENDING';
CREATE INDEX deliveries_next ON deliveries (next_attempt_at) WHERE status = 'PENDING';
CREATE INDEX deliveries_status ON deliveries (status, finished_at);
