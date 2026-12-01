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
  | "set_walk"; // humanoid: walking direction / speed, used in gait "walk"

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
  };
}

/** Backend -> web (WebSocket). */
export type ServerMsg =
  | TelemetryMsg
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
