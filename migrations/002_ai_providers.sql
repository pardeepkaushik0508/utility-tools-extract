-- Pauses after a failure and use per India calendar day, so a restart neither retries early nor
-- forgets what a free tier has already given today.
CREATE TABLE ai_providers (
  -- Provider, or provider/model.
  id TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  blocked_until BIGINT NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE ai_use (
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  tokens BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider)
);
