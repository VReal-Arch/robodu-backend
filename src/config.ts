import dotenv from "dotenv";
dotenv.config();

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
};
