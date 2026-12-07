-- Personify Decision API — Postgres schema (Phase 1).
-- Runs on Neon in production and PGlite (in-process) in tests and local dev.
-- The outcome store (decisions + outcomes) is append-only: no UPDATE or DELETE except
-- DELETE /v1/profile/{user}, which removes everything for that user.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,                -- usr_…
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  holdout       JSONB NOT NULL DEFAULT '{}'      -- { "<domain>": true } = never shown suggestions
);

CREATE TABLE IF NOT EXISTS agents (
  id            TEXT PRIMARY KEY,                -- agt_…
  owner         TEXT NOT NULL,                   -- builder account id
  name          TEXT NOT NULL,
  api_key_hash  TEXT NOT NULL,                   -- sha256 of the key; the key itself is never stored
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS grants (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id      TEXT NOT NULL REFERENCES agents(id),
  domains       TEXT[] NOT NULL,
  expires_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at    TIMESTAMPTZ,
  PRIMARY KEY (user_id, agent_id)
);

CREATE TABLE IF NOT EXISTS dials (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain        TEXT NOT NULL,
  level         TEXT NOT NULL CHECK (level IN ('off','low','medium','high')),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, domain)
);

-- Outcome store, part 1: every decision with its raw and calibrated probabilities.
CREATE TABLE IF NOT EXISTS decisions (
  id                  TEXT PRIMARY KEY,          -- dec_…
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id            TEXT NOT NULL,
  domain              TEXT NOT NULL,
  ts                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  state_digest        JSONB NOT NULL,
  questions           JSONB NOT NULL,
  raw                 JSONB NOT NULL,
  answers             JSONB NOT NULL,
  action              TEXT NOT NULL CHECK (action IN ('act','ask','interrupt')),
  threshold           DOUBLE PRECISION NOT NULL,
  engine_version      TEXT NOT NULL,
  calibration_version TEXT NOT NULL,
  shadow              BOOLEAN NOT NULL DEFAULT false,
  holdout             BOOLEAN NOT NULL DEFAULT false,
  latency_ms          INTEGER NOT NULL,
  cost_usd            DOUBLE PRECISION NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS decisions_user_domain_ts ON decisions (user_id, domain, ts DESC);

-- Outcome store, part 2: what actually happened. Several outcomes per decision are allowed
-- (e.g. accepted, then later returned); the latest one is the label.
CREATE TABLE IF NOT EXISTS outcomes (
  id            TEXT PRIMARY KEY,                -- out_…
  decision_id   TEXT NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  outcome       TEXT NOT NULL CHECK (outcome IN ('accepted','rejected','edited','undone','returned','disputed')),
  final         JSONB,
  finals        JSONB,
  signal        TEXT NOT NULL CHECK (signal IN ('explicit','implicit')),
  note          TEXT
);
CREATE INDEX IF NOT EXISTS outcomes_decision ON outcomes (decision_id, ts DESC);

-- Per-user state: distilled, verified preferences per domain.
CREATE TABLE IF NOT EXISTS user_state (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain        TEXT NOT NULL,
  snapshot      JSONB NOT NULL,                  -- UserStateSnapshot
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, domain)
);

-- Candidate lessons: written to user_state only after repeat outcomes confirm them.
CREATE TABLE IF NOT EXISTS lesson_candidates (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain        TEXT NOT NULL,
  text          TEXT NOT NULL,
  support       INTEGER NOT NULL DEFAULT 1,
  contradictions INTEGER NOT NULL DEFAULT 0,
  source_decisions TEXT[] NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Calibration: per (user, domain, question_type), plus pooled priors (user_id = '*').
CREATE TABLE IF NOT EXISTS calibration (
  user_id       TEXT NOT NULL,                   -- '*' for the pooled prior
  domain        TEXT NOT NULL,
  question_type TEXT NOT NULL CHECK (question_type IN ('choice','noul','score')),
  params        JSONB NOT NULL,                  -- CalibrationParams
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, domain, question_type)
);

-- Audit log of every decision and grant change.
CREATE TABLE IF NOT EXISTS audit_log (
  id            BIGSERIAL PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor         TEXT NOT NULL,                   -- agent id, user id, or 'system'
  action        TEXT NOT NULL,                   -- decide | report_outcome | grant | revoke | export | delete
  user_id       TEXT,
  ref_id        TEXT,
  meta          JSONB NOT NULL DEFAULT '{}'
);

-- Engine and calibration versions with their eval-gate results, for staged rollout.
CREATE TABLE IF NOT EXISTS engine_versions (
  version       TEXT PRIMARY KEY,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  eval          JSONB NOT NULL DEFAULT '{}',     -- holdout metrics; gate pass/fail
  rollout_pct   INTEGER NOT NULL DEFAULT 0 CHECK (rollout_pct BETWEEN 0 AND 100)
);

-- User keys for the user-scoped API (/v1/me/*, /v1/profile/*): only the sha256 of the key is stored.
-- Separate from agent keys. Removed with the user (DELETE /v1/profile/{user}).
CREATE TABLE IF NOT EXISTS user_keys (
  key_hash      TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_keys_user ON user_keys (user_id);
