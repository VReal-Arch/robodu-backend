/**
 * Mock ESP32 fleet for testing the pipeline without hardware.
 * Each virtual robot runs the PID plant sim locally (as the real firmware
 * would), publishes telemetry over MQTT, and obeys incoming commands.
 *
 *   npm run mock
 */
import mqtt from "mqtt";
import { config } from "./config";
import { CommandMsg, Gait, PID, RobotId, RobotState, TelemetryMsg } from "./types";

const P = config.topicPrefix;
const DT = 0.05;

// Homing mirrors the master firmware: kits whose id starts with one of these types
// must be homed before START is accepted (HOMING_TYPES in robodu-master.ino).
//   MOCK_HOMING_TYPES  comma list of types      (default "rot_pend")
//   MOCK_HOMING_MS     how long homing takes    (default 4000)
//   MOCK_HOMING_FAIL   comma list of robot ids whose homing always fails, to test
//                      the failure path        (e.g. "rot_pend_2")
const HOMING_TYPES = (process.env.MOCK_HOMING_TYPES ?? "rot_pend").split(",").map((x) => x.trim()).filter(Boolean);
const HOMING_MS = parseInt(process.env.MOCK_HOMING_MS || "4000", 10);
const HOMING_FAIL = (process.env.MOCK_HOMING_FAIL ?? "").split(",").map((x) => x.trim()).filter(Boolean);

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

interface PlantCfg {
  id: RobotId;
  type: "pid" | "humanoid";
  yMin: number;
  yMax: number;
  uMax: number;
  unstable: number;
  ctrl: number;
  damp: number;
  vMax: number;
  iMax: number;
  pidDef: PID;
  dist: number;
}

const TYPE_PLANTS: PlantCfg[] = [
  { id: "ball_beam", type: "pid", yMin: -15, yMax: 15, uMax: 30, unstable: 0, ctrl: 1.6, damp: 0.35, vMax: 70, iMax: 40, pidDef: { kp: 4, ki: 0.2, kd: 2.6 }, dist: 7 },
  { id: "bi_rotor", type: "pid", yMin: -40, yMax: 40, uMax: 100, unstable: 0, ctrl: 0.9, damp: 0.85, vMax: 130, iMax: 60, pidDef: { kp: 3, ki: 0.5, kd: 1.4 }, dist: 16 },
  { id: "lin_pend", type: "pid", yMin: -25, yMax: 25, uMax: 100, unstable: 9, ctrl: 1.2, damp: 0.25, vMax: 220, iMax: 30, pidDef: { kp: 13, ki: 0, kd: 3 }, dist: 10 },
  { id: "rot_pend", type: "pid", yMin: -25, yMax: 25, uMax: 100, unstable: 11, ctrl: 1.3, damp: 0.22, vMax: 240, iMax: 30, pidDef: { kp: 15, ki: 0, kd: 3.4 }, dist: 9 },
  { id: "humanoid", type: "humanoid", yMin: -15, yMax: 15, uMax: 0, unstable: 0, ctrl: 0, damp: 0, vMax: 0, iMax: 0, pidDef: { kp: 0, ki: 0, kd: 0 }, dist: 0 },
];

// expand each type into 3 units: ball_beam_1, ball_beam_2, ...
const UNITS_PER_TYPE = 3;
const PLANTS: PlantCfg[] = TYPE_PLANTS.flatMap((t) =>
  Array.from({ length: UNITS_PER_TYPE }, (_, i) => ({ ...t, id: `${t.id}_${i + 1}` }))
);

interface Sim {
  cfg: PlantCfg;
  setpoint: number;
  pid: PID;
  running: boolean;
  gait: Gait;
  y: number;
  yd: number;
  I: number;
  pe: number;
  u: number;
  disturb: number;
  roll: number;
  pitch: number;
  needsHoming: boolean;
  homed: boolean;
  homingActive: boolean;
  homingFailed: boolean;
  homingStart: number;
  /** humanoid robto_v3 mock (2026-12-07) */
  hmMode: number;
  hmCh: number[];
  hmT: number;
  hmCycle: number;
  hmLog: string[];
}

// robto_v3 HOME pose, channels 1..13 (index 0 = ch1)
const HM_HOME = [85, 87, 108, 70, 120, 60, 85, 95, 80, 85, 180, 40, 90];
const HM_MODES: Record<string, [number, string]> = {
  walk: [1, ">> Mulai JALAN MAJU KONTINU (IK + IMU). Ketik 'stop' untuk berhenti."],
  walk_rl: [2, ">> Mulai JALAN KONTINU SIKLUS R1..R5 & L1..L5 (tunggu IMU konstan 1 dtk tiap selesai siklus)."],
  march: [3, ">> Mulai MARCH JALAN DI TEMPAT (IK + IMU). Ketik 'stop' untuk berhenti."],
  balance: [4, ">> [MODE BALANCE AKTIF] Robot menjaga keseimbangan aktif (CoM + Crouch + Rem)."],
  balance_cp: [5, ">> [MODE BALANCE_CP AKTIF] Ankle Strategy (lutut diam) + Capture-Point Step 2D!"],
};

/** Mimic robto_v3's text parser just enough to exercise the dashboard. */
function hmCommand(s: Sim, raw: string) {
  const line = raw.trim();
  const low = line.toLowerCase();
  if (low === "stop" || low === "home") {
    s.hmMode = 0;
    s.hmCh = [...HM_HOME];
    s.hmLog.push(">> Berhenti, kembali mulus ke Homing...");
    return;
  }
  if (HM_MODES[low]) {
    s.hmMode = HM_MODES[low][0];
    s.hmCycle = 0;
    s.hmLog.push(HM_MODES[low][1]);
    return;
  }
  if (low === "status" || low === "tel_cfg") {
    s.hmLog.push(`>> [MOCK] mode ${s.hmMode}, siklus ${s.hmCycle}`);
    s.hmLog.push("@CFG,6.0,2.5,18.0,35.0,22.0,4.0,6.0,2.5,6.5,3.5,3.20,480,650,120,1,1000,0.80,8.0,1.05,2.35,0.25,1,18.0,28.0,50.0,10.0,0.68,9.5,550,1,1.60,1.20,-1,2.20,0.32,0.85,0.95,0.55,1.80,16.5,18.0,1,1,1,2.40");
    return;
  }
  const m = /^(\d{1,2})\s+(-?\d+(?:\.\d+)?)$/.exec(line);
  if (m) {
    const ch = parseInt(m[1], 10);
    if (ch >= 1 && ch <= 13) {
      s.hmMode = 0;
      s.hmCh[ch - 1] = clamp(parseFloat(m[2]), 0, 180);
      s.hmLog.push(`>> Manual Ch ${ch} -> ${Math.round(s.hmCh[ch - 1])} deg`);
      return;
    }
  }
  const t = /^([a-z_]+)\s+(-?\d+(?:\.\d+)?)/.exec(low);
  if (t) {
    s.hmLog.push(`>> ${t[1]} = ${t[2]}`);
    return;
  }
  s.hmLog.push(`>> [MOCK] ${line}`);
}

function hmStep(s: Sim) {
  s.hmT += DT;
  const w = s.hmT * 2 * Math.PI * 0.6;
  if (s.hmMode === 1 || s.hmMode === 2 || s.hmMode === 3) {
    const sw = Math.sin(w);
    const lift = Math.max(0, Math.sin(w));
    const liftR = Math.max(0, -Math.sin(w));
    s.hmCh = [...HM_HOME];
    s.hmCh[0] += 6 * sw; s.hmCh[1] += 6 * sw; // ankle roll
    s.hmCh[8] -= 6 * sw; s.hmCh[9] -= 6 * sw; // hip roll
    s.hmCh[6] -= 14 * lift; s.hmCh[4] += 20 * lift; s.hmCh[2] -= 8 * lift; // left leg swing
    s.hmCh[7] += 14 * liftR; s.hmCh[5] -= 20 * liftR; s.hmCh[3] += 8 * liftR; // right leg swing
    s.hmCh[10] -= 12 * sw; s.hmCh[11] -= 12 * sw;
    s.roll = 4 * sw;
    s.pitch = 1.5 * Math.sin(2 * w);
    const cyc = Math.floor(s.hmT * 0.6);
    if (cyc !== s.hmCycle) {
      s.hmCycle = cyc;
      s.hmLog.push(`>> Pasang Siklus R1-5 & L1-5 selesai: #${cyc}`);
    }
  } else if (s.hmMode === 4 || s.hmMode === 5) {
    s.roll = clamp(s.roll + (Math.random() - 0.5) * 1.2 - s.roll * 0.1, -8, 8);
    s.pitch = clamp(s.pitch + (Math.random() - 0.5) * 1.2 - s.pitch * 0.1, -8, 8);
    s.hmCh[8] = HM_HOME[8] - s.roll * 0.8;
    s.hmCh[9] = HM_HOME[9] - s.roll * 0.8;
    s.hmCh[2] = HM_HOME[2] + s.pitch * 0.6;
    s.hmCh[3] = HM_HOME[3] - s.pitch * 0.6;
  } else {
    s.roll *= 0.9;
    s.pitch *= 0.9;
  }
}

const sims: Record<string, Sim> = {};
for (const cfg of PLANTS) {
  const needsHoming = HOMING_TYPES.some((t) => cfg.id.startsWith(t));
  sims[cfg.id] = {
    cfg,
    setpoint: 0,
    pid: { ...cfg.pidDef },
    // a kit that needs homing starts stopped, like the real firmware
    running: cfg.type === "pid" && !needsHoming,
    gait: "balance",
    y: (Math.random() - 0.5) * 2,
    yd: 0,
    I: 0,
    pe: 0,
    u: 0,
    disturb: (Math.random() - 0.5) * cfg.dist,
    roll: 0,
    pitch: 0,
    needsHoming,
    homed: false,
    homingActive: false,
    homingFailed: false,
    homingStart: 0,
    hmMode: 0,
    hmCh: [...HM_HOME],
    hmT: 0,
    hmCycle: 0,
    hmLog: [],
  };
}

const client = mqtt.connect(config.mqttUrl, {
  username: config.mqttUsername,
  password: config.mqttPassword,
  reconnectPeriod: 2000,
});

client.on("connect", () => {
  console.log(`[mock] connected to ${config.mqttUrl}`);
  client.subscribe(`${P}/+/command`);
});

client.on("message", (topic, buf) => {
  const id = topic.split("/")[1];
  const s = sims[id];
  if (!s) return;
  let cmd: CommandMsg;
  try {
    cmd = JSON.parse(buf.toString());
  } catch {
    return;
  }
  const p = cmd.payload || {};
  switch (cmd.action) {
    case "set_setpoint":
      if (typeof p.setpoint === "number") s.setpoint = p.setpoint;
      break;
    case "set_pid":
      s.pid = { kp: p.kp ?? s.pid.kp, ki: p.ki ?? s.pid.ki, kd: p.kd ?? s.pid.kd };
      break;
    case "homing":
      // same refusals as the firmware: not a homing kit / already homing / running
      if (!s.needsHoming || s.homingActive || s.running) break;
      s.homed = false;
      s.homingFailed = false;
      s.homingActive = true;
      s.homingStart = Date.now();
      console.log(`[mock] ${id}: homing started`);
      break;
    case "start":
      if (s.needsHoming && !s.homed) break; // firmware: "start ditolak: belum homing"
      s.running = true;
      break;
    case "stop":
    case "estop":
      if (s.homingActive) {
        // stop cancels a running homing and drops the zero position
        s.homingActive = false;
        s.homed = false;
        console.log(`[mock] ${id}: homing cancelled`);
      }
      s.running = false;
      if (s.cfg.type === "humanoid") {
        s.gait = "idle";
        if (s.hmMode !== 0) hmCommand(s, "stop");
      }
      break;
    case "set_gait":
      if (p.gait) s.gait = p.gait;
      break;
    case "hm_cmd":
      if (s.cfg.type === "humanoid" && typeof p.line === "string") hmCommand(s, p.line);
      break;
  }
});

function stepPid(s: Sim) {
  const c = s.cfg;
  if (s.homingActive) {
    // the slave drives the arm to the reference point: settle toward zero
    s.yd *= 0.9;
    s.y *= 0.97;
    s.u = 0;
    return;
  }
  if (!s.running) {
    if (c.unstable > 0) {
      const ydd = c.unstable * s.y - c.damp * s.yd;
      s.yd += ydd * DT;
      s.y = clamp(s.y + s.yd * DT, c.yMin * 1.25, c.yMax * 1.25);
    } else {
      s.yd *= 0.94;
      s.y = clamp(s.y + s.yd * DT, c.yMin * 1.25, c.yMax * 1.25);
    }
    s.u = 0;
    return;
  }
  const e = s.setpoint - s.y;
  const sat = Math.abs(s.u) >= c.uMax * 0.99;
  if (!(sat && Math.sign(e) === Math.sign(s.I))) s.I = clamp(s.I + e * DT, -c.iMax, c.iMax);
  const de = (e - s.pe) / DT;
  s.pe = e;
  s.u = clamp(s.pid.kp * e + s.pid.ki * s.I + s.pid.kd * de, -c.uMax, c.uMax);
  const ydd = c.unstable * s.y + c.ctrl * s.u - c.damp * s.yd + s.disturb;
  s.disturb *= 0.82;
  s.yd = clamp(s.yd + ydd * DT, -c.vMax, c.vMax);
  s.y = clamp(s.y + s.yd * DT, c.yMin * 1.3, c.yMax * 1.3);
}

// physics @ 20 Hz
setInterval(() => {
  for (const s of Object.values(sims)) {
    if (s.homingActive && Date.now() - s.homingStart >= HOMING_MS) {
      s.homingActive = false;
      if (HOMING_FAIL.includes(s.cfg.id)) {
        s.homed = false;
        s.homingFailed = true;
        console.log(`[mock] ${s.cfg.id}: homing FAILED (simulated)`);
      } else {
        s.homed = true;
        console.log(`[mock] ${s.cfg.id}: homing done`);
      }
    }
    if (s.cfg.type === "pid") stepPid(s);
    else if (s.cfg.id.startsWith("humanoid")) hmStep(s);
    else {
      const active = s.gait !== "idle";
      s.roll = active ? clamp(s.roll + (Math.random() - 0.5) * 2 - s.roll * 0.12, -14, 14) : s.roll * 0.9;
      s.pitch = active ? clamp(s.pitch + (Math.random() - 0.5) * 2 - s.pitch * 0.12, -14, 14) : s.pitch * 0.9;
    }
  }
}, DT * 1000);

// disturbance impulses
setInterval(() => {
  for (const s of Object.values(sims)) {
    if (s.cfg.type === "pid" && s.running && Math.random() < 0.5) {
      s.disturb += (Math.random() - 0.5) * s.cfg.dist;
    }
  }
}, 3500);

// publish telemetry @ 20 Hz + heartbeat @ 1 Hz
setInterval(() => {
  for (const s of Object.values(sims)) {
    const state: RobotState =
      s.cfg.type === "humanoid"
        ? s.gait === "idle" ? "idle" : "balancing"
        : s.homingActive ? "homing"
        : s.running ? "balancing"
        : "idle";
    const msg: TelemetryMsg = {
      type: "telemetry",
      robotId: s.cfg.id,
      ts: Date.now(),
      setpoint: s.setpoint,
      actual: s.cfg.type === "humanoid" ? s.roll : s.y,
      error: s.cfg.type === "humanoid" ? 0 : s.setpoint - s.y,
      output: s.u,
      pid: s.pid,
      imu: { roll: s.roll, pitch: s.pitch },
      state,
      health: { sensor: true, motor: true },
      link: true,
    };
    if (s.cfg.type === "humanoid") {
      const busy = s.hmMode !== 0;
      msg.state = busy ? "balancing" : "idle";
      msg.actual = s.pitch;
      msg.output = s.hmMode;
      msg.hm = {
        v: 1,
        m: s.hmMode,
        f: 1 | 4 | 8 | 16 | (busy ? 32 : 0),
        w: 255,
        n: s.hmCycle,
        c: s.hmCh.map((v) => Math.round(v * 10)),
        a: [Math.round(s.pitch * 100), Math.round(s.roll * 100), 0],
        r: [0, 0, 0],
        q: [10000, 0, 0, 0],
        p: [0, 0, 0],
        l: [0, 0, 0],
        k: [0, 0, 0],
      };
    }
    // like the firmware: only kits that need homing report these two fields
    if (s.needsHoming) {
      msg.homed = s.homed;
      msg.homingFailed = s.homingFailed;
    }
    client.publish(`${P}/${s.cfg.id}/telemetry`, JSON.stringify(msg));
  }
}, DT * 1000);

// humanoid serial output -> robodu/<id>/log, batched like the master board (~150 ms)
setInterval(() => {
  for (const s of Object.values(sims)) {
    if (!s.hmLog.length) continue;
    const lines = s.hmLog.splice(0, 32);
    client.publish(`${P}/${s.cfg.id}/log`, JSON.stringify({ type: "log", robotId: s.cfg.id, ts: Date.now(), lines }));
  }
}, 150);

setInterval(() => {
  for (const s of Object.values(sims)) {
    client.publish(`${P}/${s.cfg.id}/heartbeat`, JSON.stringify({ type: "heartbeat", robotId: s.cfg.id, ts: Date.now() }));
  }
}, 1000);

console.log("[mock] 5 virtual ESP32 robots running - publishing telemetry");
if (HOMING_TYPES.length) console.log(`[mock] homing required before start: ${HOMING_TYPES.join(", ")} (${HOMING_MS} ms)`);
