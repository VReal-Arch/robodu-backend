import { PID, RobotId } from "./types";

export const UNITS_PER_TYPE = 3;

export type RobotFamily = "ball_beam" | "bi_rotor" | "lin_pend" | "rot_pend" | "humanoid";

interface SafeRange {
  id: RobotId;
  family: RobotFamily;
  unit: number;
  type: "pid" | "humanoid";
  setMin: number;
  setMax: number;
  pidMax: PID;
}

// Safe bounds per TYPE; expanded into units below.
const TYPES: { family: RobotFamily; type: "pid" | "humanoid"; setMin: number; setMax: number; pidMax: PID }[] = [
  { family: "ball_beam", type: "pid", setMin: -12, setMax: 12, pidMax: { kp: 30, ki: 5, kd: 15 } },
  { family: "bi_rotor", type: "pid", setMin: -30, setMax: 30, pidMax: { kp: 25, ki: 8, kd: 12 } },
  { family: "lin_pend", type: "pid", setMin: -10, setMax: 10, pidMax: { kp: 40, ki: 5, kd: 12 } },
  { family: "rot_pend", type: "pid", setMin: -8, setMax: 8, pidMax: { kp: 45, ki: 5, kd: 14 } },
  { family: "humanoid", type: "humanoid", setMin: 0, setMax: 0, pidMax: { kp: 20, ki: 5, kd: 5 } }, // pid = balance gains
];

export const SAFE: Record<string, SafeRange> = {};
for (const t of TYPES) {
  for (let u = 1; u <= UNITS_PER_TYPE; u++) {
    const id = `${t.family}_${u}`;
    SAFE[id] = { id, family: t.family, unit: u, type: t.type, setMin: t.setMin, setMax: t.setMax, pidMax: t.pidMax };
  }
}

export const ROBOT_IDS = Object.keys(SAFE) as RobotId[];

export function isKnownRobot(id: string): id is RobotId {
  return id in SAFE;
}

/**
 * Humanoid joint limits in degrees from the home (standing) pose, channel 1..13.
 * Sign convention is anatomical, the same for left and right:
 *   pitch + = forward / flexion, knee + = bend, ankle pitch + = toes up,
 *   roll + = outward, arm + = forward / up, head + = look left.
 * Must match HUMANOID_JOINTS in the web (lib/humanoid.ts) and the slave firmware.
 */
export const HUMANOID_JOINT_LIMITS: [number, number][] = [
  [-25, 25], // 1  ankle roll L
  [-25, 25], // 2  ankle roll R
  [-45, 45], // 3  ankle pitch L
  [-45, 45], // 4  ankle pitch R
  [0, 120], // 5  knee L
  [0, 120], // 6  knee R
  [-30, 90], // 7  hip pitch L
  [-30, 90], // 8  hip pitch R
  [-25, 25], // 9  hip roll L
  [-25, 25], // 10 hip roll R
  [-60, 120], // 11 arm L
  [-60, 120], // 12 arm R
  [-90, 90], // 13 head pan
];
