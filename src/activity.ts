import { config } from "./config";
import { Db } from "./db";
import { CommandMsg, RobotId, TelemetryMsg } from "./types";

/**
 * 2026-12-11: turns what the backend sees (telemetry, heartbeats, commands,
 * watchdog) into rows for the database: events, sessions and sampled telemetry.
 * Kept out of index.ts so the command path stays readable.
 */

const FALLEN_FLAG = 128; // HumanoidTelemetry.f bit: robot has fallen
const CAUSE_WINDOW_MS = 15_000; // a start/stop command explains a run change within this time
const COALESCE_MS = 1000; // streaming commands: at most one row per second per control

/** A kit counts as "running" while it balances, or (humanoid) while any mode other than idle is active. */
export function isRunning(msg: TelemetryMsg | undefined): boolean {
  if (!msg) return false;
  if (msg.hm && typeof msg.hm.m === "number") return msg.hm.m > 0;
  return msg.state === "balancing";
}

/**
 * Commands that stream ~10x/s while a slider or joystick moves. They are stored,
 * but at most once per second per control (first and last value always kept).
 */
export function streamingKey(cmd: CommandMsg): string | null {
  if (cmd.action === "set_joints" || cmd.action === "set_walk") return `${cmd.robotId}|${cmd.action}`;
  if (cmd.action === "hm_cmd") {
    const line = (cmd.payload?.line ?? "").trim();
    if (/\s/.test(line)) return `${cmd.robotId}|hm_cmd|${line.split(/\s+/)[0].toLowerCase()}`;
  }
  return null;
}

interface Cause {
  at: number;
  what: string; // e.g. "web:start", "keypad:stop", "web:estop"
}

export class ActivityLog {
  private lastSample = new Map<RobotId, number>();
  private lastStart = new Map<RobotId, Cause>();
  private lastStop = new Map<RobotId, Cause>();
  private coalesce = new Map<string, { timer: ReturnType<typeof setTimeout>; pending: CommandMsg | null }>();

  constructor(private db: Db) {}

  // ---------------------------------------------------------------- devices

  /** Call before StateManager.applyTelemetry, with the previous telemetry. */
  telemetry(msg: TelemetryMsg, prev: TelemetryMsg | undefined, wasConnected: boolean) {
    const id = msg.robotId;
    const now = Date.now();
    // After a watchdog drop the old session was closed, so a kit that comes back
    // still running starts a new one.
    const wasRunning = wasConnected && isRunning(prev);
    const running = isRunning(msg);

    if (!wasConnected) {
      this.db.logEvent("robot", "online", id, {
        via: "telemetry",
        state: msg.state,
        link: msg.link,
        homed: msg.homed,
      });
    }

    if (prev) {
      if (prev.state !== msg.state) {
        this.db.logEvent("robot", "state_change", id, { from: prev.state, to: msg.state });
      }
      if (prev.state === "homing" && msg.state !== "homing") {
        this.db.logEvent("robot", msg.homed ? "homing_done" : "homing_ended", id, { homed: msg.homed });
      }
      if (msg.homingFailed && !prev.homingFailed) this.db.logEvent("robot", "homing_failed", id);
      if (typeof msg.link === "boolean" && prev.link !== msg.link) {
        this.db.logEvent("robot", msg.link ? "link_up" : "link_down", id);
      }
      const h0 = prev.health;
      const h1 = msg.health;
      if (h1 && (!h0 || h0.sensor !== h1.sensor || h0.motor !== h1.motor)) {
        this.db.logEvent("robot", "health_change", id, { from: h0 ?? null, to: h1 });
      }
      if (
        msg.pid &&
        prev.pid &&
        (msg.pid.kp !== prev.pid.kp || msg.pid.ki !== prev.pid.ki || msg.pid.kd !== prev.pid.kd)
      ) {
        this.db.logEvent("robot", "pid_change", id, { from: prev.pid, to: msg.pid });
      }
      if (msg.hm && prev.hm) {
        if (msg.hm.m !== prev.hm.m) this.db.logEvent("robot", "humanoid_mode", id, { from: prev.hm.m, to: msg.hm.m });
        const fell = (msg.hm.f & FALLEN_FLAG) !== 0;
        if (fell !== ((prev.hm.f & FALLEN_FLAG) !== 0)) this.db.logEvent("robot", fell ? "fallen" : "recovered", id);
      }
    }

    // Sessions: one row per run, opened/closed on what the kit reports, so runs
    // started from the keypad or analog panel are recorded too.
    if (running && !wasRunning) {
      const c = this.recent(this.lastStart, id, now);
      const by = c ?? (!prev ? "already_running" : !wasConnected ? "reconnected" : "device");
      this.db.openSession(id, by);
      this.db.logEvent("robot", "run_started", id, { by });
    } else if (!running && wasRunning) {
      const c = this.recent(this.lastStop, id, now);
      const reason = c ?? (msg.state === "fault" ? "fault" : "device");
      this.db.closeSession(id, reason);
      this.db.logEvent("robot", "run_stopped", id, { reason, state: msg.state });
    }

    // Sampled telemetry.
    const active = running || msg.state === "homing";
    const every = active ? config.telemetryLogMs : config.telemetryIdleLogMs;
    const changed = running !== wasRunning;
    if (every > 0 || (changed && config.telemetryLogMs > 0)) {
      const last = this.lastSample.get(id) ?? 0;
      if (changed || now - last >= every) {
        this.lastSample.set(id, now);
        this.db.logTelemetry(msg, running);
      }
    }
  }

  heartbeat(id: RobotId, wasConnected: boolean) {
    if (!wasConnected) this.db.logEvent("robot", "online", id, { via: "heartbeat" });
  }

  /** Watchdog dropped the kit; prev = its last telemetry. */
  offline(id: RobotId, prev: TelemetryMsg | undefined) {
    const wasRunning = isRunning(prev);
    this.db.logEvent("robot", "offline", id, {
      reason: "watchdog",
      timeoutMs: config.watchdogTimeoutMs,
      wasRunning,
      safeStopSent: true,
    });
    if (wasRunning) this.db.closeSession(id, "offline");
    this.lastSample.delete(id);
  }

  // ---------------------------------------------------------------- commands

  /** An accepted command (already forwarded to the robot). */
  command(cmd: CommandMsg) {
    const now = Date.now();
    const tag = `${cmd.source ?? "web"}:${cmd.action}`;
    if (cmd.action === "start") this.lastStart.set(cmd.robotId, { at: now, what: tag });
    if (cmd.action === "stop" || cmd.action === "estop") this.lastStop.set(cmd.robotId, { at: now, what: tag });
    if (cmd.action === "hm_cmd") {
      const l = (cmd.payload?.line ?? "").trim().toLowerCase();
      if (l === "stop" || l === "home") this.lastStop.set(cmd.robotId, { at: now, what: `${cmd.source ?? "web"}:hm_${l}` });
      else if (l && !/\s/.test(l)) this.lastStart.set(cmd.robotId, { at: now, what: `${cmd.source ?? "web"}:hm_${l}` });
    }

    const key = streamingKey(cmd);
    if (!key) {
      this.db.logChange(cmd);
      return;
    }
    const slot = this.coalesce.get(key);
    if (slot) {
      slot.pending = cmd; // keep only the latest; written when the timer fires
      return;
    }
    this.db.logChange(cmd); // first value right away
    this.armCoalesce(key);
  }

  /** E-stop goes to every kit; recorded once, and as the stop cause for each kit. */
  estop(cmd: CommandMsg, ids: RobotId[]) {
    const now = Date.now();
    for (const id of ids) this.lastStop.set(id, { at: now, what: `${cmd.source ?? "web"}:estop` });
    this.db.logChange(cmd);
    this.db.logEvent("command", "estop_all", null, { by: cmd.source ?? "web", robots: ids.length });
  }

  rejected(cmd: CommandMsg, reason: string) {
    this.db.logEvent("command", "rejected", cmd.robotId ?? null, {
      action: cmd.action,
      source: cmd.source,
      reason,
      payload: cmd.payload ?? null,
    });
  }

  private armCoalesce(key: string) {
    const timer = setTimeout(() => {
      const slot = this.coalesce.get(key);
      if (!slot) return;
      if (slot.pending) {
        this.db.logChange(slot.pending);
        slot.pending = null;
        this.coalesce.delete(key);
        this.armCoalesce(key); // keep throttling while the slider is still moving
      } else {
        this.coalesce.delete(key);
      }
    }, COALESCE_MS);
    this.coalesce.set(key, { timer, pending: null });
  }

  /** Write any held-back streaming values (on shutdown). */
  flushPending() {
    for (const [key, slot] of this.coalesce) {
      clearTimeout(slot.timer);
      if (slot.pending) this.db.logChange(slot.pending);
      this.coalesce.delete(key);
    }
  }

  private recent(map: Map<RobotId, Cause>, id: RobotId, now: number): string | null {
    const c = map.get(id);
    if (!c || now - c.at > CAUSE_WINDOW_MS) return null;
    map.delete(id);
    return c.what;
  }
}
