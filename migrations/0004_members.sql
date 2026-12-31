-- Membership (see MEMBER_SETUP.md). Additive only: nothing here touches the
-- prediction or community tables. No passwords, photos, birthdays or phones.
CREATE TABLE members (
  id TEXT PRIMARY KEY,                       -- public member number, e.g. M-7K2QX9TB
  display_name TEXT,
  team TEXT,                                 -- result-page layout: team name, NONE, or PS:/TS: + team
  news_opt_in INTEGER NOT NULL DEFAULT 0,
  news_changed_at INTEGER,
  terms_version TEXT NOT NULL,
  terms_accepted_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER NOT NULL
);

-- Login methods are keys attached to a member. A provider account belongs to
-- one member only; equal e-mail addresses are never merged automatically.
CREATE TABLE member_identities (
  provider TEXT NOT NULL CHECK (provider IN ('google', 'line', 'email')),
  subject TEXT NOT NULL,                     -- Google/LINE user id, or the e-mail address
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  email TEXT,                                -- verified address only
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject),
  UNIQUE (member_id, provider)
);

CREATE TABLE member_sessions (
  token_hash TEXT PRIMARY KEY,               -- SHA-256; the raw token lives only in the cookie
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX member_sessions_member_idx ON member_sessions (member_id);
CREATE INDEX member_sessions_expiry_idx ON member_sessions (expires_at);

CREATE TABLE member_picks (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  game_id TEXT NOT NULL,                     -- e.g. 2026-A-001
  created_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, game_id)
) WITHOUT ROWID;

-- What a device merge added, so it can be undone for 7 days.
CREATE TABLE member_merges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  added_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX member_merges_member_idx ON member_merges (member_id, id);

-- One live e-mail code per address; keyed hashes, no plain addresses.
CREATE TABLE member_login_codes (
  email_hash TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE TABLE member_mail_log (
  bucket TEXT NOT NULL,                      -- keyed hash of address or IP, or 'all'
  sent_at INTEGER NOT NULL
);
CREATE INDEX member_mail_log_idx ON member_mail_log (bucket, sent_at);
