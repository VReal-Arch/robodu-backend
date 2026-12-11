import { Pool } from "pg";
import { config } from "./config";
import { CommandMsg, PID, Preset, RobotId, TelemetryMsg } from "./types";

/**
 * PostgreSQL (Supabase) access + activity logging.
 *
 * 2026-12-11: every event is logged, not only dashboard commands.
 *   command_history  accepted commands from the dashboard (as before)
 *   event_log        everything else: backend start/stop, broker up/down, robot
 *                    online/offline, state changes, homing, rejected commands,
 *                    dashboard connect/disconnect, humanoid serial lines
 *   sessions         one row per run of a kit (start -> stop), with who/why
 *   telemetry_log    sampled telemetry while a kit is running or homing
 *
 * Writes are queued and sent in batches every DB_FLUSH_MS. If the database is
 * unreachable (wrong DATABASE_URL, Supabase paused, network down) the rows stay
 * in memory and are retried, and the failure is printed to the console and
 * shown in /health -> dbLog. Earlier versions swallowed these errors, so a
 * broken connection went unnoticed.
 */

type EventCategory = "system" | "broker" | "robot" | "web" | "command" | "serial";

interface EventRow {
  at: Date;
  category: EventCategory;
  event: string;
  robotId: RobotId | null;
  detail: unknown;
}

interface CommandRow {
  at: Date;
  cmd: CommandMsg;
}

interface TelemetryRow {
  at: Date;
  msg: TelemetryMsg;
  running: boolean;
}

/** Session open/close, applied in order. */
type SessionOp =
  | { kind: "open"; at: Date; robotId: RobotId; startedBy: string }
  | { kind: "close"; at: Date; robotId: RobotId; reason: string };

const MAX_QUEUE = 20_000; // rows kept in memory while the database is down
const BATCH = 500; // rows per INSERT

function dbTarget(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || "5432"}${u.pathname}`;
  } catch {
    return "(invalid DATABASE_URL)";
  }
}

/** Explain the errors people actually hit with Supabase. */
function hint(msg: string): string {
  if (/tenant or user not found/i.test(msg))
    return " -> Supabase project paused/deleted, or wrong project ref in the user name (postgres.<ref>)";
  if (/password authentication failed/i.test(msg)) return " -> wrong database password in DATABASE_URL";
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return " -> host name in DATABASE_URL not found";
  if (/ECONNREFUSED/i.test(msg) && /localhost|127\.0\.0\.1/.test(config.databaseUrl))
    return " -> DATABASE_URL points to localhost; set it to the Supabase connection string";
  if (/ETIMEDOUT|timeout/i.test(msg)) return " -> database not reachable (firewall, paused project or network)";
  return "";
}

export class Db {
  private pool: Pool | null = null;
  ready = false;
  readonly target = dbTarget(config.databaseUrl);

  // diagnostics for /health
  lastError: string | null = null;
  lastErrorAt: Date | null = null;
  lastWriteAt: Date | null = null;
  rowsWritten = 0;
  rowsDropped = 0;

  private commands: CommandRow[] = [];
  private events: EventRow[] = [];
  private telemetry: TelemetryRow[] = [];
  private sessionOps: SessionOp[] = [];
  private flushing = false;
  private failing = false;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private initTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  async init() {
    if (!process.env.DATABASE_URL) {
      console.warn(
        "[db] DATABASE_URL is not set -> using the local default " +
          this.target +
          ". Nothing will be stored in Supabase until it is set.",
      );
    }
    const isLocal = /localhost|127\.0\.0\.1/.test(config.databaseUrl);
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      // Managed Postgres (Supabase, Neon, ...) requires TLS. Local Docker does not.
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
      max: 5, // stay well under Supabase's free-tier connection limit
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
    });
    // An idle client that dies (Supabase restart, network blip) must not crash the process.
    this.pool.on("error", (e) => this.noteError("pool", e));

    await this.tryInit();
    this.flushTimer = setInterval(() => void this.flush(), config.dbFlushMs);
    if (config.telemetryRetentionDays > 0) {
      this.pruneTimer = setInterval(() => void this.prune(), 6 * 3600_000);
    }
  }

  /** Create tables; retry every 30 s until the database answers. */
  private async tryInit() {
    if (!this.pool) return;
    try {
      await this.createSchema();
      // Sessions left open by a crash or a hosting restart.
      await this.pool.query(
        "UPDATE sessions SET ended_at = now(), end_reason = 'backend_restart' WHERE ended_at IS NULL",
      );
      this.ready = true;
      this.lastError = null;
      console.log(`[db] PostgreSQL connected (${this.target})`);
      void this.prune();
      void this.flush();
    } catch (e) {
      this.ready = false;
      this.noteError("init", e);
      console.warn("[db] retrying database setup in 30 s (events are kept in memory meanwhile)");
      if (this.initTimer) clearTimeout(this.initTimer);
      this.initTimer = setTimeout(() => void this.tryInit(), 30_000);
    }
  }

  private async createSchema() {
    const q = (sql: string) => this.pool!.query(sql);
    await q(`
      CREATE TABLE IF NOT EXISTS presets (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        robot_id   TEXT NOT NULL,
        kp         REAL NOT NULL,
        ki         REAL NOT NULL,
        kd         REAL NOT NULL,
        created_at BIGINT NOT NULL
      )`);
    await q(`
      CREATE TABLE IF NOT EXISTS command_history (
        id        BIGSERIAL PRIMARY KEY,
        ts        TIMESTAMPTZ NOT NULL DEFAULT now(),
        robot_id  TEXT NOT NULL,
        source    TEXT NOT NULL,
        action    TEXT NOT NULL,
        payload   JSONB
      )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_cmdhist_robot_ts ON command_history (robot_id, ts DESC)`);

    await q(`
      CREATE TABLE IF NOT EXISTS event_log (
        id        BIGSERIAL PRIMARY KEY,
        ts        TIMESTAMPTZ NOT NULL DEFAULT now(),
        category  TEXT NOT NULL,
        event     TEXT NOT NULL,
        robot_id  TEXT,
        detail    JSONB
      )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_event_ts ON event_log (ts DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS idx_event_robot_ts ON event_log (robot_id, ts DESC)`);

    await q(`
      CREATE TABLE IF NOT EXISTS sessions (
        id         SERIAL PRIMARY KEY,
        robot_id   TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        ended_at   TIMESTAMPTZ
      )`);
    await q(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS started_by TEXT`);
    await q(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS end_reason TEXT`);
    await q(`CREATE INDEX IF NOT EXISTS idx_sessions_robot ON sessions (robot_id, started_at DESC)`);

    await q(`
      CREATE TABLE IF NOT EXISTS telemetry_log (
        id         BIGSERIAL PRIMARY KEY,
        robot_id   TEXT NOT NULL,
        ts         BIGINT NOT NULL,
        setpoint   REAL,
        actual     REAL,
        error      REAL,
        output     REAL
      )`);
    for (const col of [
      "recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()",
      "kp REAL",
      "ki REAL",
      "kd REAL",
      "state TEXT",
      "running BOOLEAN",
      "link BOOLEAN",
      "imu JSONB",
      "hm JSONB",
    ]) {
      await q(`ALTER TABLE telemetry_log ADD COLUMN IF NOT EXISTS ${col}`);
    }
    await q(`CREATE INDEX IF NOT EXISTS idx_telemetry_robot_ts ON telemetry_log (robot_id, ts)`);
    await q(`CREATE INDEX IF NOT EXISTS idx_telemetry_robot_rec ON telemetry_log (robot_id, recorded_at DESC)`);

    // Supabase exposes tables in "public" through its REST API with the anon key.
    // RLS without policies closes that door; this backend connects as the table
    // owner, which RLS does not restrict.
    for (const t of ["event_log", "sessions", "telemetry_log"]) {
      await q(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
    }
  }

  private noteError(where: string, e: unknown) {
    const msg = (e as Error)?.message ?? String(e);
    this.lastError = `${where}: ${msg}`;
    this.lastErrorAt = new Date();
    // Print the first failure of a streak, not one line per retry.
    if (!this.failing || where !== "write") {
      console.error(`[db] ${where} failed: ${msg}${hint(msg)}`);
    }
    if (where === "write") this.failing = true;
  }

  // ---------------------------------------------------------------- logging API

  /** Record an accepted command (dashboard, keypad or analog) as history. */
  logChange(cmd: CommandMsg): void {
    this.commands.push({ at: new Date(), cmd });
    this.trim(this.commands);
  }

  /** Record any other event. */
  logEvent(category: EventCategory, event: string, robotId: RobotId | null = null, detail?: unknown): void {
    this.events.push({ at: new Date(), category, event, robotId, detail: detail ?? null });
    this.trim(this.events);
  }

  logTelemetry(msg: TelemetryMsg, running: boolean): void {
    this.telemetry.push({ at: new Date(), msg, running });
    this.trim(this.telemetry);
  }

  openSession(robotId: RobotId, startedBy: string): void {
    this.sessionOps.push({ kind: "open", at: new Date(), robotId, startedBy });
  }

  closeSession(robotId: RobotId, reason: string): void {
    this.sessionOps.push({ kind: "close", at: new Date(), robotId, reason });
  }

  get queued(): number {
    return this.commands.length + this.events.length + this.telemetry.length + this.sessionOps.length;
  }

  private trim(arr: unknown[]) {
    if (arr.length > MAX_QUEUE) {
      const n = arr.length - MAX_QUEUE;
      arr.splice(0, n);
      this.rowsDropped += n;
    }
  }

  /** Send queued rows. Safe to call any time; never throws. */
  async flush(): Promise<void> {
    if (!this.pool || !this.ready || this.flushing || this.queued === 0) return;
    this.flushing = true;
    try {
      // Order matters only for sessions (open before close); the rest is independent.
      while (this.sessionOps.length) {
        const op = this.sessionOps[0];
        if (op.kind === "open") {
          // A kit can only have one open session.
          await this.pool.query(
            "UPDATE sessions SET ended_at=$2, end_reason='superseded' WHERE robot_id=$1 AND ended_at IS NULL",
            [op.robotId, op.at],
          );
          await this.pool.query("INSERT INTO sessions(robot_id, started_at, started_by) VALUES($1,$2,$3)", [
            op.robotId,
            op.at,
            op.startedBy,
          ]);
        } else {
          await this.pool.query(
            "UPDATE sessions SET ended_at=$2, end_reason=$3 WHERE robot_id=$1 AND ended_at IS NULL",
            [op.robotId, op.at, op.reason],
          );
        }
        this.sessionOps.shift();
        this.rowsWritten++;
      }

      await this.insertBatched(
        this.commands,
        "command_history(ts, robot_id, source, action, payload)",
        5,
        (r) => [r.at, r.cmd.robotId, r.cmd.source ?? "web", r.cmd.action, r.cmd.payload ? JSON.stringify(r.cmd.payload) : null],
      );
      await this.insertBatched(this.events, "event_log(ts, category, event, robot_id, detail)", 5, (r) => [
        r.at,
        r.category,
        r.event,
        r.robotId,
        r.detail == null ? null : JSON.stringify(r.detail),
      ]);
      await this.insertBatched(
        this.telemetry,
        "telemetry_log(recorded_at, robot_id, ts, setpoint, actual, error, output, kp, ki, kd, state, running, link, imu, hm)",
        15,
        ({ at, msg, running }) => [
          at,
          msg.robotId,
          Number.isFinite(msg.ts) ? Math.round(msg.ts) : at.getTime(),
          num(msg.setpoint),
          num(msg.actual),
          num(msg.error),
          num(msg.output),
          num(msg.pid?.kp),
          num(msg.pid?.ki),
          num(msg.pid?.kd),
          msg.state ?? null,
          running,
          typeof msg.link === "boolean" ? msg.link : null,
          msg.imu ? JSON.stringify(msg.imu) : null,
          msg.hm ? JSON.stringify(msg.hm) : null,
        ],
      );

      this.lastWriteAt = new Date();
      if (this.failing) {
        console.log(`[db] writes working again (${this.queued} rows still queued)`);
        this.failing = false;
        this.lastError = null;
      }
    } catch (e) {
      this.noteError("write", e);
      // Table missing (someone dropped it) -> run setup again.
      if ((e as { code?: string }).code === "42P01") {
        this.ready = false;
        void this.tryInit();
      }
    } finally {
      this.flushing = false;
    }
  }

  /** Multi-row INSERT; rows are removed from the queue only after they are stored. */
  private async insertBatched<T>(queue: T[], target: string, cols: number, toParams: (r: T) => unknown[]) {
    while (queue.length) {
      const rows = queue.slice(0, BATCH);
      const params: unknown[] = [];
      const tuples = rows.map((r, i) => {
        params.push(...toParams(r));
        return `(${Array.from({ length: cols }, (_, c) => `$${i * cols + c + 1}`).join(",")})`;
      });
      await this.pool!.query(`INSERT INTO ${target} VALUES ${tuples.join(",")}`, params);
      queue.splice(0, rows.length);
      this.rowsWritten += rows.length;
    }
  }

  /** Delete old telemetry and serial lines so the free 500 MB database does not fill up. */
  private async prune() {
    const days = config.telemetryRetentionDays;
    if (!this.pool || !this.ready || days <= 0) return;
    try {
      const t = await this.pool.query(
        "DELETE FROM telemetry_log WHERE recorded_at < now() - make_interval(days => $1)",
        [days],
      );
      const s = await this.pool.query(
        "DELETE FROM event_log WHERE category = 'serial' AND ts < now() - make_interval(days => $1)",
        [days],
      );
      if ((t.rowCount ?? 0) + (s.rowCount ?? 0) > 0) {
        console.log(`[db] pruned ${t.rowCount} telemetry rows and ${s.rowCount} serial lines older than ${days} days`);
      }
    } catch (e) {
      this.noteError("prune", e);
    }
  }

  /** Flush what is queued before the process exits (bounded wait). */
  async close(timeoutMs = 4000) {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.initTimer) clearTimeout(this.initTimer);
    const done = (async () => {
      while (this.flushing) await new Promise((r) => setTimeout(r, 50));
      await this.flush();
      await this.pool?.end().catch(() => undefined);
    })();
    await Promise.race([done, new Promise((r) => setTimeout(r, timeoutMs))]);
  }

  // ---------------------------------------------------------------- presets / reads

  async listPresets(robotId?: RobotId): Promise<Preset[]> {
    if (!this.pool) return [];
    const q = robotId
      ? await this.pool.query("SELECT * FROM presets WHERE robot_id=$1 ORDER BY created_at DESC", [robotId])
      : await this.pool.query("SELECT * FROM presets ORDER BY created_at DESC");
    return q.rows.map((r) => ({
      id: r.id,
      name: r.name,
      robotId: r.robot_id,
      pid: { kp: r.kp, ki: r.ki, kd: r.kd },
      createdAt: Number(r.created_at),
    }));
  }

  async addPreset(name: string, robotId: RobotId, pid: PID): Promise<Preset> {
    const preset: Preset = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      robotId,
      pid,
      createdAt: Date.now(),
    };
    if (this.pool) {
      await this.pool.query(
        "INSERT INTO presets(id,name,robot_id,kp,ki,kd,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [preset.id, preset.name, preset.robotId, pid.kp, pid.ki, pid.kd, preset.createdAt],
      );
    }
    return preset;
  }

  async deletePreset(id: string): Promise<void> {
    if (this.pool) await this.pool.query("DELETE FROM presets WHERE id=$1", [id]);
  }

  async listHistory(robotId?: RobotId, limit = 100) {
    if (!this.pool) return [];
    const q = robotId
      ? await this.pool.query(
          "SELECT robot_id, source, action, payload, ts FROM command_history WHERE robot_id=$1 ORDER BY ts DESC LIMIT $2",
          [robotId, limit],
        )
      : await this.pool.query(
          "SELECT robot_id, source, action, payload, ts FROM command_history ORDER BY ts DESC LIMIT $1",
          [limit],
        );
    return q.rows;
  }

  async listEvents(opts: { robotId?: RobotId; category?: string; limit: number }) {
    if (!this.pool) return [];
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.robotId) {
      params.push(opts.robotId);
      where.push(`robot_id = $${params.length}`);
    }
    if (opts.category) {
      params.push(opts.category);
      where.push(`category = $${params.length}`);
    }
    params.push(opts.limit);
    const q = await this.pool.query(
      `SELECT ts, category, event, robot_id, detail FROM event_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ts DESC LIMIT $${params.length}`,
      params,
    );
    return q.rows;
  }

  async listSessions(robotId: RobotId | undefined, limit: number) {
    if (!this.pool) return [];
    const q = robotId
      ? await this.pool.query(
          "SELECT id, robot_id, started_at, ended_at, started_by, end_reason FROM sessions WHERE robot_id=$1 ORDER BY started_at DESC LIMIT $2",
          [robotId, limit],
        )
      : await this.pool.query(
          "SELECT id, robot_id, started_at, ended_at, started_by, end_reason FROM sessions ORDER BY started_at DESC LIMIT $1",
          [limit],
        );
    return q.rows;
  }
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
