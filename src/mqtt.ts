import mqtt, { MqttClient } from "mqtt";
import { config } from "./config";
import { CommandMsg, HeartbeatMsg, LogMsg, RobotId, TelemetryMsg } from "./types";
import { isKnownRobot } from "./robots";

interface Handlers {
  onTelemetry: (msg: TelemetryMsg) => void;
  onHeartbeat: (msg: HeartbeatMsg) => void;
  /** 2026-12-07: humanoid serial output lines (robodu/{id}/log). */
  onLog?: (msg: LogMsg) => void;
  /** Dipanggil saat sambungan ke broker naik/turun. */
  onBrokerChange?: (connected: boolean) => void;
}

const P = config.topicPrefix;

export class MqttBridge {
  private client: MqttClient;
  /** Last error message from the broker, for /health diagnostics. */
  lastError: string | null = null;
  private wasUp = false;

  /** True while the MQTT session to the broker is up. */
  get connected(): boolean {
    return this.client?.connected ?? false;
  }

  constructor(handlers: Handlers) {
    this.client = mqtt.connect(config.mqttUrl, {
      username: config.mqttUsername,
      password: config.mqttPassword,
      reconnectPeriod: 2000,
      connectTimeout: 10_000,
      // Bawaan 60 s: kalau jalur ke HiveMQ mati diam-diam, backend baru sadar
      // 1,5 menit kemudian. 20 s membuatnya sadar dalam ~30 s.
      keepalive: 20,
      // A duplicate clientId makes the broker kick the older session, which
      // shows up as an endless connect/disconnect loop. Keep it unique.
      clientId: `robodu-backend-${Math.random().toString(16).slice(2, 10)}`,
      clean: true,
    });

    this.client.on("connect", () => {
      this.lastError = null;
      console.log(`[mqtt] connected to ${config.mqttUrl}`);
      handlers.onBrokerChange?.(true);
      this.client.subscribe([`${P}/+/telemetry`, `${P}/+/heartbeat`, `${P}/+/log`], (err) => {
        if (err) console.error("[mqtt] subscribe error", err);
        else console.log(`[mqtt] subscribed to ${P}/+/telemetry, ${P}/+/heartbeat, ${P}/+/log`);
      });
    });

    this.client.on("error", (e) => {
      this.lastError = e.message;
      console.error("[mqtt] error", e.message);
    });
    this.client.on("reconnect", () => console.log("[mqtt] reconnecting..."));
    this.client.on("close", () => {
      // "close" juga muncul saat percobaan sambung ulang gagal, jadi hanya
      // dilaporkan sekali per putus.
      if (!this.wasUp) return;
      this.wasUp = false;
      console.warn("[mqtt] koneksi ke broker terputus");
      handlers.onBrokerChange?.(false);
    });
    this.client.on("connect", () => {
      this.wasUp = true;
    });

    this.client.on("message", (topic, buf) => {
      const parts = topic.split("/"); // robodu/{id}/{kind}
      const id = parts[1];
      const kind = parts[2];
      if (!isKnownRobot(id)) return;
      let data: any;
      try {
        data = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (kind === "telemetry") {
        handlers.onTelemetry({ ...data, type: "telemetry", robotId: id as RobotId });
      } else if (kind === "heartbeat") {
        handlers.onHeartbeat({ type: "heartbeat", robotId: id as RobotId, ts: data.ts ?? Date.now() });
      } else if (kind === "log" && Array.isArray(data.lines)) {
        const lines = (data.lines as unknown[])
          .filter((l): l is string => typeof l === "string")
          .slice(0, 64)
          .map((l) => l.slice(0, 400));
        if (!lines.length) return;
        handlers.onLog?.({
          type: "log",
          robotId: id as RobotId,
          ts: typeof data.ts === "number" ? data.ts : Date.now(),
          lines,
          dropped: typeof data.dropped === "number" ? data.dropped : undefined,
        });
      }
    });
  }

  publishCommand(cmd: CommandMsg) {
    const topic = `${P}/${cmd.robotId}/command`;
    this.client.publish(topic, JSON.stringify(cmd), { qos: 1 });
  }

  /** Broadcast an e-stop command to every robot. */
  broadcastEstop(ids: RobotId[]) {
    for (const id of ids) {
      this.publishCommand({ type: "command", robotId: id, source: "web", action: "estop" });
    }
  }
}
