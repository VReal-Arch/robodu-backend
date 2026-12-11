# ROBODU Backend

Jembatan antara 5 trainer kit (ESP32) dan web dashboard.

```
ESP32 ×5  ──MQTT──►  Broker (Mosquitto)  ──►  Backend (ini)  ──WebSocket──►  Dashboard
          ◄─MQTT──                            + PostgreSQL
```

- **MQTT** untuk sisi device (ESP32 publish telemetry, subscribe command)
- **WebSocket** untuk sisi web (push telemetry real-time ke dashboard)
- **PostgreSQL** untuk menyimpan preset PID (opsional: log sesi & telemetry)
- **Fail-safe**: watchdog per robot, validasi/clamp command, e-stop broadcast

## Menjalankan

**1. Nyalakan broker + database** (paling gampang pakai Docker):

```bash
docker compose up -d      # Mosquitto :1883, PostgreSQL :5432
```

**2. Jalankan backend:**

```bash
cp .env.example .env
npm install
npm run dev               # REST + WebSocket di http://localhost:4000  (ws: /ws)
```

**3. Tes tanpa hardware** — jalankan 5 ESP32 palsu di terminal lain:

```bash
npm run mock              # publish telemetry + patuh command via MQTT
```

Buka dashboard → data langsung mengalir. Backend tetap jalan walau broker/DB belum nyala (MQTT auto-reconnect, preset nonaktif kalau DB mati).

## Struktur

```
src/
  index.ts       wiring semua: MQTT + WS + REST + watchdog
  config.ts      env config
  types.ts       kontrak pesan (telemetry / command / heartbeat)
  robots.ts      batas aman tiap robot (buat clamp)
  state.ts       state manager (single source of truth)
  failsafe.ts    validasi & clamp command
  mqtt.ts        MQTT client (subscribe telemetry, publish command)
  ws.ts          WebSocket hub (broadcast ke dashboard)
  db.ts          PostgreSQL (preset CRUD)
  sim-device.ts  5 ESP32 palsu buat testing
db/schema.sql    tabel PostgreSQL
docker-compose.yml
```

## Topic MQTT

| Topic                          | Arah                | Isi                     |
| ------------------------------ | ------------------- | ----------------------- |
| `robodu/{robotId}/telemetry`   | ESP32 → backend     | data sensor + output    |
| `robodu/{robotId}/heartbeat`   | ESP32 → backend     | penanda hidup (~1 Hz)   |
| `robodu/{robotId}/command`     | backend → ESP32     | setpoint, PID, start, homing... |

`robotId`: `ball_beam`, `bi_rotor`, `lin_pend`, `rot_pend`, `humanoid`.

## REST API

| Method | Endpoint             | Fungsi                    |
| ------ | -------------------- | ------------------------- |
| GET    | `/health`            | status server + robot     |
| GET    | `/api/presets`       | daftar preset PID         |
| POST   | `/api/presets`       | simpan preset             |
| DELETE | `/api/presets/:id`   | hapus preset              |
| GET    | `/api/history`       | history perubahan data    |
| GET    | `/api/events`        | log semua event (`?robotId=&category=&limit=`) |
| GET    | `/api/sessions`      | sesi pemakaian alat (start → stop) |

Setiap perubahan data dari dashboard (setpoint, PID, start/stop, e-stop, gait)
otomatis direkam ke tabel `command_history` di PostgreSQL sebagai riwayat.

## WebSocket (dashboard ↔ backend)

- Backend → web: `telemetry`, `state` (snapshot), `status`, `estop`, `broker`, `pong`, `hello_ack`
- Web → backend: `command` (`set_setpoint` | `set_pid` | `start` | `stop` | `estop` | `set_gait` | `homing`), `ping`, `hello`

### Handshake (24 November 2026)

Begitu WebSocket terbuka, web mengirim `{"type":"hello","client":"robodu-web","version":...,"ts":...}`.
Backend membalas `hello_ack` berisi `server`, `version`, `broker` (status HiveMQ),
`robotsOnline`/`robotsTotal`, `watchdogMs`, dan `echo` (= `ts` dari web, untuk
menghitung waktu pulang-pergi), lalu mengirim snapshot `state`. `pong` juga
membawa `echo`. Web lama yang tidak mengirim `hello` tetap jalan seperti biasa,
dan web baru yang tersambung ke backend lama tetap jalan lewat snapshot.

Semua command dari web divalidasi & di-clamp ke rentang aman sebelum diteruskan ke ESP32.

## Homing

Kit yang butuh homing (mis. `rot_pend`, ditentukan `HOMING_TYPES` di firmware master)
urutannya: **homing → start → stop**.

- Dashboard mengirim `command` dengan `action: "homing"`. Backend meneruskannya apa adanya
  ke `robodu/{robotId}/command` dan mencatatnya di `command_history`.
- Robot melaporkan lewat telemetry: `state: "homing"` selama homing berjalan, plus `homed`
  dan `homingFailed`. Dua field itu **hanya dikirim kit yang butuh homing**, jadi
  `homed !== undefined` berarti "kit ini wajib homing".
- Master menolak `start` sebelum `homed` bernilai true. Backend ikut menolaknya (log
  `[cmd] start rejected ... not homed`) supaya status "running" di dashboard tidak salah.
- `stop` membatalkan homing yang sedang berjalan. Homing tidak diterima saat kit sedang berjalan.
- Tes tanpa hardware: `npm run mock` — `rot_pend_*` butuh homing (4 detik). Opsional:
  `MOCK_HOMING_MS`, `MOCK_HOMING_TYPES`, dan `MOCK_HOMING_FAIL=rot_pend_2` untuk mensimulasikan homing gagal.

## Catatan firmware (ESP32)

Tiap ESP32 menjalankan loop PID sendiri (lokal, real-time). Backend hanya kirim
setpoint + gain dan menerima telemetry — **PID tidak dihitung di backend**.
Contoh pesan telemetry yang harus dipublish ESP32 ada di `src/types.ts`.


## Perbaikan koneksi (12 November 2026)

Dasar: commit `da57fed` (fitur homing tetap utuh). File yang diubah:
`src/config.ts`, `src/mqtt.ts`, `src/ws.ts`, `src/index.ts`, `src/types.ts`,
`.env.example`, `.env.production.example`.

- Watchdog robot 6 s (dulu 3 s). Dengan 3 s, satu lonjakan latensi HiveMQ
  sudah membuat alat di-STOP dan tampak "terputus" di web.
- Ping WebSocket tiap 20 s, dashboard yang tidak membalas ditutup; balasan
  `pong` untuk ping dari web (web baru memakainya untuk mendeteksi koneksi mati).
- Pesan `broker` ke web saat server kehilangan / mendapat lagi HiveMQ.
- Robot yang kembali lewat telemetry (sebelum heartbeat) diumumkan online.
- `/health` menampilkan `wsClients` dan `watchdogTimeoutMs`.

**Wajib di server produksi:** set `WATCHDOG_TIMEOUT_MS=6000` (atau hapus
variabelnya, bawaan kode sekarang 6000). `WS_PING_MS` opsional (bawaan 20000).

## Kenapa server sering putus (2 Desember 2026)

`api.robodu.id` berjalan sebagai aplikasi Node.js di **web hosting Hostinger**
(LiteSpeed). Menurut dokumentasi Hostinger, jenis hosting ini:

- **tidak mendukung WebSocket masuk** (hanya keluar),
- **menghentikan proses aplikasi kalau tidak ada traffic masuk** selama beberapa
  waktu, lalu menyalakannya lagi saat ada request berikutnya,
- **menghentikan pekerjaan latar** (koneksi MQTT, timer watchdog) setiap
  aplikasi di-deploy atau di-restart.

Backend ini justru butuh ketiganya: WebSocket ke dashboard, koneksi MQTT ke
HiveMQ yang selalu hidup, dan watchdog tiap detik. Akibatnya:
- dashboard sesekali "Offline",
- setelah server lama sepi, robot tampak offline sampai proses menyala lagi,
- semua status di memori hilang setiap kali proses di-restart.

**Solusi permanen:** pindahkan backend ke VPS (mis. Hostinger VPS KVM 1) atau
layanan yang menjalankan proses terus-menerus. `robodu-backend/Dockerfile` dan
`docker-compose.prod.yml` sudah siap. Dengan HiveMQ, cukup jalankan service
`backend` dan isi `MQTT_URL`/`MQTT_USERNAME`/`MQTT_PASSWORD` di `.env`.

**Sementara masih di Hostinger:**
1. Di hPanel → Node.js → Environment variables, ubah `WATCHDOG_TIMEOUT_MS`
   menjadi `6000`. Produksi masih `3000`. Kode baru juga memaksa minimal 5000.
2. Buat cron job (hPanel → Cron Jobs) atau monitor UptimeRobot yang membuka
   `https://api.robodu.id/health` tiap 1–5 menit, supaya proses tidak
   dihentikan saat sepi.
3. Pantau `uptimeS` / `startedAt` di `/health` (baru). Kalau angkanya sering
   kembali kecil, proses sedang di-restart oleh hosting.


## Log aktivitas ke Supabase (11 Desember 2026)

Semua aktivitas sekarang disimpan ke database (Supabase), bukan hanya command dari dashboard.

| Tabel             | Isi |
| ----------------- | --- |
| `command_history` | command yang diterima: start, stop, homing, setpoint, PID, gait, mode humanoid. Slider/joystick (`set_joints`, `set_walk`, tuning `hm_cmd`) ditipiskan jadi maks. 1 baris/detik (nilai pertama & terakhir selalu tersimpan) |
| `event_log`       | `system` (backend start/stop), `broker` (HiveMQ putus/sambung), `robot` (online, offline oleh watchdog, perubahan state, homing selesai/gagal, link ESP-NOW, health, PID dari alat, mode & jatuh humanoid, run start/stop), `web` (dashboard connect/disconnect/hello), `command` (ditolak + alasannya, e-stop), `serial` (baris Serial Monitor humanoid) |
| `sessions`        | satu baris per pemakaian alat: `started_at`, `ended_at`, `started_by` (`web:start`, `keypad:start`, `device`, ...), `end_reason` (`web:stop`, `web:estop`, `offline`, `fault`, `backend_stop`, ...) |
| `telemetry_log`   | sampel telemetry 1×/detik per alat selama berjalan/homing (setpoint, actual, error, output, PID, state, IMU, data humanoid) |

Tabel dibuat / di-upgrade otomatis saat backend start. Penulisan dikirim per batch tiap 2 detik.
Kalau database tidak bisa dihubungi, data ditahan di memori (maks. 20.000 baris) dan dicoba lagi,
error dicetak di log dengan petunjuk penyebabnya, dan setup database dicoba ulang tiap 30 detik.

**Cek apakah log sampai ke Supabase:** buka `/health` → bagian `dbLog`:
`ready: true`, `lastWriteAt` baru, `lastError: null`, `queued` kecil. Kalau `target` berisi
`localhost:5432`, berarti `DATABASE_URL` belum di-set di server.

Pengaturan (env): `TELEMETRY_LOG_MS` (1000), `TELEMETRY_IDLE_LOG_MS` (0 = tidak simpan saat diam),
`TELEMETRY_RETENTION_DAYS` (30; telemetry & baris serial lebih tua dihapus otomatis agar database
gratis 500 MB tidak penuh; command, event lain, dan sesi tidak pernah dihapus), `LOG_SERIAL` (1),
`DB_FLUSH_MS` (2000).

Tabel `event_log`, `sessions`, `telemetry_log` memakai Row Level Security tanpa policy, jadi tidak
bisa dibaca lewat REST API Supabase dengan anon key. Backend tetap bisa karena masuk sebagai pemilik tabel.
