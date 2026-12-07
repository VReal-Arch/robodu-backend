import { CommandMsg, RobotId } from "./types";
import { GAITS } from "./types";
import { HUMANOID_JOINT_LIMITS, SAFE } from "./robots";

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/**
 * Validate & clamp a command payload to safe ranges before it is forwarded to
 * the ESP32. Returns a sanitized command, or null if it should be rejected.
 */
export function sanitizeCommand(cmd: CommandMsg): CommandMsg | null {
  const safe = SAFE[cmd.robotId];
  if (!safe) return null;

  const out: CommandMsg = { ...cmd, payload: { ...cmd.payload } };
  const p = out.payload!;

  switch (cmd.action) {
    case "set_setpoint":
      if (typeof p.setpoint !== "number" || Number.isNaN(p.setpoint)) return null;
      p.setpoint = clamp(p.setpoint, safe.setMin, safe.setMax);
      return out;

    case "set_pid":
      // humanoid: the gains drive the balance controller (gait "balance")
      p.kp = clamp(num(p.kp), 0, safe.pidMax.kp);
      p.ki = clamp(num(p.ki), 0, safe.pidMax.ki);
      p.kd = clamp(num(p.kd), 0, safe.pidMax.kd);
      return out;

    case "set_gait":
      if (safe.type !== "humanoid") return null;
      if (!p.gait || !GAITS.includes(p.gait)) return null;
      return out;

    case "set_joints": {
      if (safe.type !== "humanoid") return null;
      const j = p.joints;
      if (!Array.isArray(j) || j.length !== HUMANOID_JOINT_LIMITS.length) return null;
      if (!j.every((v) => typeof v === "number" && Number.isFinite(v))) return null;
      p.joints = j.map((v, i) => Math.round(clamp(v, HUMANOID_JOINT_LIMITS[i][0], HUMANOID_JOINT_LIMITS[i][1])));
      return { ...out, payload: { joints: p.joints } };
    }

    case "set_walk": {
      if (safe.type !== "humanoid") return null;
      const w = p.walk;
      if (!w || typeof w !== "object") return null;
      p.walk = {
        vx: Math.round(clamp(num(w.vx), -100, 100)),
        vy: Math.round(clamp(num(w.vy), -100, 100)),
        wz: Math.round(clamp(num(w.wz), -100, 100)),
        speed: Math.round(clamp(num(w.speed), 0, 100)),
        step: Math.round(clamp(num(w.step), 0, 100)),
      };
      return { ...out, payload: { walk: p.walk } };
    }

    case "hm_cmd": {
      // One robto_v3 command line (same as its Serial Monitor). The firmware
      // clamps every value itself; here we only keep it a short, printable line.
      if (safe.type !== "humanoid") return null;
      if (typeof p.line !== "string") return null;
      const line = p.line.trim();
      if (line.length < 1 || line.length > 120 || !/^[\x20-\x7E]+$/.test(line)) return null;
      return { ...out, payload: { line } };
    }

    // Homing is allowed for any known robot. The master board decides which kits
    // actually need it (HOMING_TYPES) and ignores the command for the rest, so the
    // list of homing kits lives in one place: the firmware.
    case "homing":
    case "start":
    case "stop":
    case "estop":
      return out;

    default:
      return null;
  }
}

function num(v: unknown): number {
  return typeof v === "number" && !Number.isNaN(v) ? v : 0;
}
