import dotenv from "dotenv";
dotenv.config();

function intEnv(name: string, def: number, min: number): number {
  const v = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) ? Math.max(min, v) : def;
}

export const config = {
  port: parseInt(process.env.PORT || "4000", 10),
  mqttUrl: process.env.MQTT_URL || "mqtt://localhost:1883",
  mqttUsername: process.env.MQTT_USERNAME || undefined,
  mqttPassword: process.env.MQTT_PASSWORD || undefined,
  databaseUrl: process.env.DATABASE_URL || "postgres://robodu:robodu@localhost:5432/robodu",
  // Robot dianggap putus kalau tidak ada heartbeat/telemetry selama ini.
  // Heartbeat datang tiap 1 s lewat HiveMQ (cluster Eropa, latensi dari
  // Indonesia ~300 ms dan bisa melonjak). 3 s terlalu ketat: satu lonjakan
  // latensi sudah membuat robot di-stop dan tampak "terputus" di web.
  // Di bawah 5 s dipaksa naik (produksi sempat tertinggal di 3000 -> robot
  // sering tampak putus). Nilai asli dari env tetap dicatat saat start.
  watchdogTimeoutMs: Math.max(5000, parseInt(process.env.WATCHDOG_TIMEOUT_MS || "6000", 10) || 6000),
  // Interval ping WebSocket ke dashboard. Proxy hosting menutup koneksi WS
  // yang diam ~60 s, dan koneksi yang mati diam-diam (laptop pindah WiFi)
  // baru ketahuan lewat ping ini.
  wsPingMs: parseInt(process.env.WS_PING_MS || "20000", 10),
  topicPrefix: process.env.TOPIC_PREFIX || "robodu",
  // ---- Activity logging to PostgreSQL / Supabase (2026-12-11) ----
  // Queued rows are sent to the database in one batch this often.
  dbFlushMs: intEnv("DB_FLUSH_MS", 2000, 250),
  // One telemetry sample per kit per this many ms while it runs or homes. 0 = off.
  telemetryLogMs: intEnv("TELEMETRY_LOG_MS", 1000, 0),
  // Sample rate while a kit is connected but idle. 0 = off (default, saves space).
  telemetryIdleLogMs: intEnv("TELEMETRY_IDLE_LOG_MS", 0, 0),
  // Telemetry samples and humanoid serial lines older than this are deleted so
  // the free 500 MB Supabase database does not fill up. 0 = keep forever.
  // Commands, events and sessions are never deleted.
  telemetryRetentionDays: intEnv("TELEMETRY_RETENTION_DAYS", 30, 0),
  // Store humanoid serial-monitor lines in event_log (category "serial").
  logSerial: process.env.LOG_SERIAL !== "0",
};
