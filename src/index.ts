import http from "http";
import express from "express";
import cors from "cors";
import { config } from "./config";
import { StateManager } from "./state";
import { MqttBridge } from "./mqtt";
import { WsHub } from "./ws";
import { Db } from "./db";
import { ActivityLog, isRunning } from "./activity";
import { sanitizeCommand } from "./failsafe";
import { ROBOT_IDS, isKnownRobot } from "./robots";
import { CommandMsg, RobotId } from "./types";

// Waktu proses start: hosting yang mematikan/me-restart proses (mis. Node.js di
// web hosting Hostinger) terlihat dari uptime yang terus kembali kecil.
const STARTED_AT = new Date();
const uptimeS = () => Math.round(process.uptime());
const VERSION = "2026.12.11";

async function main() {
  const state = new StateManager();
  console.log(
    `[boot] pid ${process.pid} start ${STARTED_AT.toISOString()} | watchdog ${config.watchdogTimeoutMs} ms` +
      (process.env.WATCHDOG_TIMEOUT_MS ? ` (env ${process.env.WATCHDOG_TIMEOUT_MS})` : ""),
  );
  // Dideklarasikan lebih dulu karena callback MQTT memakainya; isinya dibuat
  // setelah server HTTP siap.
  let hub: WsHub;
  const db = new Db();
  await db.init();
  const activity = new ActivityLog(db);
  db.logEvent("system", "backend_start", null, {
    pid: process.pid,
    version: VERSION,
    node: process.version,
    watchdogMs: config.watchdogTimeoutMs,
    db: db.target,
  });

  // ---- MQTT (device side) ----
  const mqtt = new MqttBridge({
    onTelemetry: (msg) => {
      // Robot yang sempat dianggap putus lalu langsung mengirim telemetry
      // (belum ada heartbeat) juga harus diumumkan online lagi ke web.
      const before = state.isConnected(msg.robotId);
      activity.telemetry(msg, state.lastTelemetry(msg.robotId), before);
      state.applyTelemetry(msg);
      if (!before) hub.broadcast({ type: "status", robotId: msg.robotId, connected: true });
      hub.broadcast(msg); // forward live telemetry to dashboards
    },
    onHeartbeat: (msg) => {
      const before = state.isConnected(msg.robotId);
      activity.heartbeat(msg.robotId, before);
      state.touch(msg.robotId);
      if (!before) hub.broadcast({ type: "status", robotId: msg.robotId, connected: true });
    },
    // 2026-12-07: keluaran Serial humanoid (tab Monitor di web), diteruskan apa adanya.
    onLog: (msg) => {
      hub?.broadcast(msg);
      if (config.logSerial) db.logEvent("serial", "lines", msg.robotId, { lines: msg.lines, dropped: msg.dropped });
    },
    // Dashboard perlu tahu bedanya "robot mati" dan "server kehilangan broker".
    onBrokerChange: (connected) => {
      hub?.broadcast({ type: "broker", connected });
      db.logEvent("broker", connected ? "connected" : "disconnected", null, {
        url: config.mqttUrl.replace(/\/\/.*@/, "//"),
        error: connected ? undefined : mqtt?.lastError ?? undefined,
      });
    },
  });

  // ---- HTTP + REST (presets) ----
  const app = express();
  app.use(cors());
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      uptimeS: uptimeS(),
      startedAt: STARTED_AT.toISOString(),
      pid: process.pid,
      db: db.ready,
      // 2026-12-11: is activity logging reaching the database?
      dbLog: {
        target: db.target,
        ready: db.ready,
        lastWriteAt: db.lastWriteAt,
        lastError: db.lastError,
        lastErrorAt: db.lastErrorAt,
        queued: db.queued,
        rowsWritten: db.rowsWritten,
        rowsDropped: db.rowsDropped,
      },
      mqtt: mqtt.connected,
      mqttUrl: config.mqttUrl.replace(/\/\/.*@/, "//"), // no credentials
      mqttError: mqtt.lastError,
      wsClients: hub.clientCount,
      watchdogTimeoutMs: config.watchdogTimeoutMs,
      robots: state.snapshot(),
      estop: state.estop,
    });
  });

  app.get("/api/presets", async (req, res) => {
    const robotId = req.query.robotId as RobotId | undefined;
    res.json(await db.listPresets(robotId && isKnownRobot(robotId) ? robotId : undefined));
  });

  app.post("/api/presets", async (req, res) => {
    const { name, robotId, pid } = req.body || {};
    if (!name || !isKnownRobot(robotId) || !pid) {
      return res.status(400).json({ error: "name, robotId, pid required" });
    }
    res.json(await db.addPreset(name, robotId, pid));
  });

  app.delete("/api/presets/:id", async (req, res) => {
    await db.deletePreset(req.params.id);
    res.json({ ok: true });
  });

  app.get("/api/history", async (req, res) => {
    const robotId = req.query.robotId as RobotId | undefined;
    const limit = Math.min(parseInt((req.query.limit as string) || "100", 10) || 100, 500);
    res.json(await db.listHistory(robotId && isKnownRobot(robotId) ? robotId : undefined, limit));
  });

  app.get("/api/events", async (req, res) => {
    const robotId = req.query.robotId as RobotId | undefined;
    const category = typeof req.query.category === "string" ? req.query.category : undefined;
    const limit = Math.min(parseInt((req.query.limit as string) || "100", 10) || 100, 500);
    try {
      res.json(await db.listEvents({ robotId: robotId && isKnownRobot(robotId) ? robotId : undefined, category, limit }));
    } catch (e) {
      res.status(503).json({ error: (e as Error).message });
    }
  });

  app.get("/api/sessions", async (req, res) => {
    const robotId = req.query.robotId as RobotId | undefined;
    const limit = Math.min(parseInt((req.query.limit as string) || "100", 10) || 100, 500);
    try {
      res.json(await db.listSessions(robotId && isKnownRobot(robotId) ? robotId : undefined, limit));
    } catch (e) {
      res.status(503).json({ error: (e as Error).message });
    }
  });

  const server = http.createServer(app);

  // ---- WebSocket (web side) ----
  hub = new WsHub({
    server,
    pingMs: config.wsPingMs,
    getSnapshot: () => ({ type: "state", robots: state.snapshot() }),
    getHello: () => {
      const robots = Object.values(state.snapshot());
      return {
        server: "robodu-backend",
        version: VERSION,
        broker: mqtt.connected,
        robotsOnline: robots.filter((r) => r.connected).length,
        robotsTotal: robots.length,
        watchdogMs: config.watchdogTimeoutMs,
        uptimeS: uptimeS(),
        startedAt: STARTED_AT.toISOString(),
      };
    },
    onCommand: (cmd) => handleWebCommand(cmd),
    onClientEvent: (event, info) => db.logEvent("web", `dashboard_${event}`, null, info),
  });

  function handleWebCommand(cmd: CommandMsg) {
    if (cmd.action === "estop") {
      state.estop = true;
      for (const id of ROBOT_IDS) state.setDesired(id, { running: false, gait: "idle" });
      mqtt.broadcastEstop(ROBOT_IDS);
      hub.broadcast({ type: "estop", active: true });
      hub.broadcast({ type: "state", robots: state.snapshot() });
      activity.estop(cmd, ROBOT_IDS);
      console.log("[cmd] E-STOP broadcast to all robots");
      return;
    }

    const clean = sanitizeCommand(cmd);
    if (!clean) {
      console.warn("[cmd] rejected", cmd.action, cmd.robotId);
      activity.rejected(cmd, isKnownRobot(cmd.robotId) ? "invalid_payload" : "unknown_robot");
      return;
    }

    // The master board refuses START until the kit is homed. Catch it here as
    // well, so a rejected start is not recorded as "running" or logged as history.
    if (clean.action === "start" && state.homedStatus(clean.robotId) === false) {
      console.warn(`[cmd] start rejected: ${clean.robotId} is not homed`);
      activity.rejected(clean, "not_homed");
      hub.broadcast({ type: "state", robots: state.snapshot() }); // undo the dashboard's optimistic "running"
      return;
    }

    // reflect desired state locally
    if (clean.action === "set_setpoint" && clean.payload?.setpoint !== undefined) {
      state.setDesired(clean.robotId, { setpoint: clean.payload.setpoint });
    } else if (clean.action === "set_pid") {
      state.setDesired(clean.robotId, {
        pid: { kp: clean.payload!.kp!, ki: clean.payload!.ki!, kd: clean.payload!.kd! },
      });
    } else if (clean.action === "start") {
      state.setDesired(clean.robotId, { running: true });
    } else if (clean.action === "stop") {
      state.setDesired(clean.robotId, { running: false });
    } else if (clean.action === "set_gait" && clean.payload?.gait) {
      state.setDesired(clean.robotId, { gait: clean.payload.gait });
    } else if (clean.action === "hm_cmd") {
      const l = (clean.payload?.line ?? "").toLowerCase();
      if (l === "stop" || l === "home") state.setDesired(clean.robotId, { running: false, gait: "idle" });
    }

    mqtt.publishCommand(clean); // forward to ESP32
    // Recorded as history. set_joints / set_walk / hm_cmd tuning lines stream
    // ~10x/s while a slider is dragged; those are thinned to one row per second.
    activity.command(clean);
    hub.broadcast({ type: "state", robots: state.snapshot() });
  }

  // ---- Watchdog: auto-disconnect robots that stop reporting ----
  setInterval(() => {
    const dropped = state.markStale(Date.now(), config.watchdogTimeoutMs);
    for (const id of dropped) {
      activity.offline(id, state.lastTelemetry(id));
      console.warn(`[watchdog] ${id} went stale -> safe-stop`);
      mqtt.publishCommand({ type: "command", robotId: id, source: "web", action: "stop" });
      hub.broadcast({ type: "status", robotId: id, connected: false });
    }
    if (dropped.length) hub.broadcast({ type: "state", robots: state.snapshot() });
  }, 1000);

  // Hosting restarts / idle shutdowns: record it and send what is still queued.
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, async () => {
      if (stopping) return;
      stopping = true;
      console.warn(`[boot] ${sig} diterima setelah ${uptimeS()} s -> proses berhenti (hosting me-restart / idle?)`);
      activity.flushPending();
      for (const id of ROBOT_IDS) {
        if (state.isConnected(id) && isRunning(state.lastTelemetry(id))) db.closeSession(id, "backend_stop");
      }
      db.logEvent("system", "backend_stop", null, { signal: sig, uptimeS: uptimeS() });
      await db.close();
      process.exit(0);
    });
  }

  server.listen(config.port, () => {
    console.log(`[http] REST + WebSocket on http://localhost:${config.port} (ws path /ws)`);
  });
}

main().catch((e) => {
  console.error("fatal", e);
  process.exit(1);
});
