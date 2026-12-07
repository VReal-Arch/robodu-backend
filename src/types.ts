export type RobotId = string;
/** "pose" (2026-12-01) = humanoid holds the joint angles sent with set_joints. */
export type Gait = "idle" | "stand" | "balance" | "walk" | "pose";
export const GAITS: Gait[] = ["idle", "stand", "balance", "walk", "pose"];

/** Humanoid walking command (set_walk). All values are percentages. */
export interface WalkCmd {
  vx: number; // -100..100, + = forward
  vy: number; // -100..100, + = step to the robot's left
  wz: number; // -100..100, + = turn left (counter-clockwise from above)
  speed: number; // 0..100, step frequency
  step: number; // 0..100, foot lift / step length
}
export type RobotState = "balancing" | "idle" | "fault" | "homing";

export interface PID {
  kp: number;
  ki: number;
  kd: number;
}

/** Published by ESP32 -> broker -> backend on robodu/{robotId}/telemetry */
export interface TelemetryMsg {
  type: "telemetry";
  robotId: RobotId;
  ts: number;
  setpoint: number;
  actual: number;
  error: number;
  output: number;
  pid: PID;
  imu?: { roll: number; pitch: number };
  state: RobotState;
  health?: { sensor: boolean; motor: boolean };
  /**
   * Only present for kits that must be homed before start (HOMING_TYPES on the
   * master board, e.g. rot_pend). Absent for every other kit, so the dashboard
   * uses "homed !== undefined" to know a kit needs homing.
   */
  homed?: boolean;
  homingFailed?: boolean;
  /**
   * 2026-12-07: true = the master board currently hears the kit's slave
   * (fresh ESP-NOW packet). Drives the "Trainer kit tersambung" /
   * "Robot tersambung" notification. Absent on older master firmware.
   */
  link?: boolean;
  /** 2026-12-07: humanoid robto_v3 full telemetry (scaled integers). */
  hm?: HumanoidTelemetry;
}

/**
 * Humanoid telemetry from the master board (en_hmtel in espnow_link.h).
 * Integers with fixed scales so the MQTT payload stays small.
 */
export interface HumanoidTelemetry {
  v: number; // struct version
  m: number; // RunMode: 0 idle, 1 walk, 2 walk_rl, 3 march, 4 balance, 5 balance_cp, 6 imu_stream
  f: number; // flags: 1 imu ok, 2 imu sim, 4 imu_wait, 8 autostep, 16 backlash, 32 busy, 64 usb @TEL, 128 fallen
  w: number; // IMU-constant progress 0..100, 255 = not waiting
  n: number; // walk cycle number
  c: number[]; // 13 servo angles, ch1..ch13, x0.1 deg
  a: number[]; // pitch, roll, yaw x0.01 deg
  r: number[]; // pitch/roll/yaw rate x0.1 deg/s
  q: number[]; // quaternion w,x,y,z x1e-4
  p: number[]; // pelvis x,y,z x0.1 mm
  l: number[]; // left foot x,y,z x0.1 mm
  k: number[]; // right foot x,y,z x0.1 mm
}

/** 2026-12-07: robot serial output lines, robodu/{robotId}/log (humanoid). */
export interface LogMsg {
  type: "log";
  robotId: RobotId;
  ts: number;
  lines: string[];
  dropped?: number;
}

/** Published by ESP32 on robodu/{robotId}/heartbeat (~1 Hz). */
export interface HeartbeatMsg {
  type: "heartbeat";
  robotId: RobotId;
  ts: number;
}

export type CommandAction =
  | "set_setpoint"
  | "set_pid"
  | "start"
  | "stop"
  | "estop"
  | "set_gait"
  | "homing"
  | "set_joints" // humanoid: 13 joint angles (deg from home pose), used in gait "pose"
  | "set_walk" // humanoid: walking direction / speed, used in gait "walk"
  | "hm_cmd"; // humanoid robto_v3 (2026-12-07): one text command line, e.g. "walk_rl", "kp_r 2.4"

/** Web -> backend, then backend -> broker -> ESP32 on robodu/{robotId}/command */
export interface CommandMsg {
  type: "command";
  robotId: RobotId;
  source: "web" | "keypad" | "analog";
  action: CommandAction;
  payload?: {
    setpoint?: number;
    kp?: number;
    ki?: number;
    kd?: number;
    gait?: Gait;
    /** set_joints: 13 angles in degrees, PCA9685 channel order 1..13 (index 0 = ch1). */
    joints?: number[];
    walk?: WalkCmd;
    /** hm_cmd: one serial-monitor command line for the robto_v3 firmware. */
    line?: string;
  };
}

/** Backend -> web (WebSocket). */
export type ServerMsg =
  | TelemetryMsg
  | LogMsg
  | { type: "state"; robots: Record<string, PublicRobotState> }
  | { type: "status"; robotId: RobotId; connected: boolean }
  | { type: "estop"; active: boolean }
  | { type: "pong"; ts: number; echo?: number }
  | { type: "broker"; connected: boolean }
  | HelloAckMsg;

/**
 * Balasan handshake (2026-11-24). Dashboard mengirim {type:"hello"} begitu
 * WebSocket terbuka; server menjawab dengan identitasnya dan kondisi jalur di
 * belakangnya (broker MQTT, robot online), lalu mengirim snapshot state.
 * `echo` = ts milik dashboard, untuk menghitung waktu pulang-pergi.
 */
export interface HelloAckMsg {
  type: "hello_ack";
  server: string;
  version: string;
  ts: number;
  echo?: number;
  broker: boolean;
  robotsOnline: number;
  robotsTotal: number;
  watchdogMs: number;
  /** Detik sejak proses backend start. Kecil terus = hosting me-restart proses. */
  uptimeS?: number;
  startedAt?: string;
}

export interface PublicRobotState {
  robotId: RobotId;
  connected: boolean;
  running: boolean;
  gait: Gait;
  setpoint: number;
  pid: PID;
  last?: TelemetryMsg;
}

export interface Preset {
  id: string;
  name: string;
  robotId: RobotId;
  pid: PID;
  createdAt: number;
}
