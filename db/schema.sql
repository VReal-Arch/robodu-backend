-- PostgreSQL schema for ROBODU backend
CREATE TABLE IF NOT EXISTS presets (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  robot_id   TEXT NOT NULL,
  kp         REAL NOT NULL,
  ki         REAL NOT NULL,
  kd         REAL NOT NULL,
  created_at BIGINT NOT NULL
);

-- 2026-12-11: activity logging. The backend creates / upgrades these tables
-- itself on start (src/db.ts), so running this file by hand is optional.

-- One row per run of a kit (start -> stop), also for runs started on the keypad.
CREATE TABLE IF NOT EXISTS sessions (
  id         SERIAL PRIMARY KEY,
  robot_id   TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at   TIMESTAMPTZ
);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS started_by TEXT;  -- "web:start", "keypad:start", "device", ...
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS end_reason TEXT;  -- "web:stop", "web:estop", "offline", "fault", ...
CREATE INDEX IF NOT EXISTS idx_sessions_robot ON sessions (robot_id, started_at DESC);

-- Telemetry sampled while a kit runs or homes (TELEMETRY_LOG_MS, default 1 per second).
CREATE TABLE IF NOT EXISTS telemetry_log (
  id         BIGSERIAL PRIMARY KEY,
  robot_id   TEXT NOT NULL,
  ts         BIGINT NOT NULL,          -- timestamp sent by the device
  setpoint   REAL,
  actual     REAL,
  error      REAL,
  output     REAL
);
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS kp REAL;
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS ki REAL;
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS kd REAL;
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS state TEXT;
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS running BOOLEAN;
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS link BOOLEAN;
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS imu JSONB;
ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS hm JSONB;      -- humanoid telemetry
CREATE INDEX IF NOT EXISTS idx_telemetry_robot_ts ON telemetry_log (robot_id, ts);
CREATE INDEX IF NOT EXISTS idx_telemetry_robot_rec ON telemetry_log (robot_id, recorded_at DESC);

-- History of data changes (commands from the dashboard / keypad)
CREATE TABLE IF NOT EXISTS command_history (
  id        BIGSERIAL PRIMARY KEY,
  ts        TIMESTAMPTZ NOT NULL DEFAULT now(),
  robot_id  TEXT NOT NULL,
  source    TEXT NOT NULL,
  action    TEXT NOT NULL,
  payload   JSONB
);
CREATE INDEX IF NOT EXISTS idx_cmdhist_robot_ts ON command_history (robot_id, ts DESC);

-- Every other event: system, broker, robot, web, command (rejected / e-stop), serial
CREATE TABLE IF NOT EXISTS event_log (
  id        BIGSERIAL PRIMARY KEY,
  ts        TIMESTAMPTZ NOT NULL DEFAULT now(),
  category  TEXT NOT NULL,
  event     TEXT NOT NULL,
  robot_id  TEXT,
  detail    JSONB
);
CREATE INDEX IF NOT EXISTS idx_event_ts ON event_log (ts DESC);
CREATE INDEX IF NOT EXISTS idx_event_robot_ts ON event_log (robot_id, ts DESC);

-- Keep the log tables away from Supabase's public REST API (anon key).
-- The backend connects as the table owner, so it is not affected.
ALTER TABLE event_log     ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry_log ENABLE ROW LEVEL SECURITY;
