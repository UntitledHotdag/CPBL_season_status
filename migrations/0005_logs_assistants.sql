-- Game log ("看球明細") and the members' own AI assistants. Additive only.

-- One row per member and game. log_json = '' marks a log the member cleared,
-- so their other devices clear it too. updated_at decides which side is newer.
CREATE TABLE member_logs (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  game_id TEXT NOT NULL,                     -- e.g. 2027-A-001
  log_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, game_id)
) WITHOUT ROWID;

-- One row per connected assistant (OAuth grant). Only hashes of tokens are kept.
CREATE TABLE member_assistants (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,                        -- shown to the member, e.g. ChatGPT
  access_hash TEXT NOT NULL UNIQUE,
  access_expires INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE,
  refresh_prev TEXT,                         -- the one before, to notice a stolen copy
  refresh_expires INTEGER NOT NULL,
  rotated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX member_assistants_member_idx ON member_assistants (member_id);
CREATE INDEX member_assistants_prev_idx ON member_assistants (refresh_prev);

-- Authorization codes: single use, 5 minutes.
CREATE TABLE member_assistant_codes (
  code_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
