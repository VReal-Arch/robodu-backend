import { Server } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { CommandMsg, HelloAckMsg, ServerMsg } from "./types";

interface Options {
  server: Server;
  onCommand: (cmd: CommandMsg) => void;
  getSnapshot: () => ServerMsg;
  /** Isi balasan handshake (tanpa type/ts/echo). */
  getHello?: () => Omit<HelloAckMsg, "type" | "ts" | "echo">;
  /** Interval ping ke tiap dashboard (ms). 0 = matikan. */
  pingMs?: number;
  /** 2026-12-11: dashboard connect / disconnect / hello, for the activity log. */
  onClientEvent?: (event: "connected" | "disconnected" | "hello" | "timeout", info: Record<string, unknown>) => void;
}

type Live = WebSocket & { isAlive?: boolean };

export class WsHub {
  private wss: WebSocketServer;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private opts: Options) {
    this.wss = new WebSocketServer({ server: opts.server, path: "/ws" });

    this.wss.on("connection", (raw, req) => {
      const ws = raw as Live;
      ws.isAlive = true;
      console.log(`[ws] client connected (${this.wss.clients.size} aktif)`);
      const origin = typeof req?.headers?.origin === "string" ? req.headers.origin : undefined;
      opts.onClientEvent?.("connected", { clients: this.wss.clients.size, origin });
      // send current state immediately
      this.send(ws, opts.getSnapshot());

      // Balasan ping protokol WebSocket (otomatis oleh browser).
      ws.on("pong", () => {
        ws.isAlive = true;
      });

      ws.on("message", (rawMsg) => {
        ws.isAlive = true;
        let data: any;
        try {
          data = JSON.parse(rawMsg.toString());
        } catch {
          return;
        }
        // Ping tingkat aplikasi dari dashboard: browser tidak bisa mengirim
        // ping protokol, jadi dashboard memakai pesan ini untuk memastikan
        // jalurnya masih hidup.
        if (data && data.type === "ping") {
          const echo = typeof data.ts === "number" ? data.ts : undefined;
          this.send(ws, { type: "pong", ts: Date.now(), echo });
          return;
        }
        // Handshake: dashboard memperkenalkan diri, server menjawab dengan
        // identitas dan kondisi jalur, lalu snapshot terbaru supaya keduanya
        // mulai dari keadaan yang sama.
        if (data && data.type === "hello") {
          opts.onClientEvent?.("hello", {
            client: typeof data.client === "string" ? data.client.slice(0, 64) : undefined,
            version: typeof data.version === "string" ? data.version.slice(0, 64) : undefined,
          });
          if (opts.getHello) {
            const echo = typeof data.ts === "number" ? data.ts : undefined;
            this.send(ws, { type: "hello_ack", ts: Date.now(), echo, ...opts.getHello() });
          }
          this.send(ws, opts.getSnapshot());
          return;
        }
        if (data && data.type === "command" && data.robotId && data.action) {
          opts.onCommand(data as CommandMsg);
        }
      });

      ws.on("close", (code) => {
        console.log(`[ws] client disconnected (${this.wss.clients.size} aktif)`);
        opts.onClientEvent?.("disconnected", { clients: this.wss.clients.size, code });
      });
      ws.on("error", (e) => console.warn("[ws] error", e.message));
    });

    const pingMs = opts.pingMs ?? 20000;
    if (pingMs > 0) {
      // Klien yang tidak membalas satu putaran ping dianggap mati dan ditutup,
      // supaya broadcast tidak menumpuk di koneksi yang sudah hilang. Ping ini
      // juga menjaga koneksi tetap "aktif" di mata proxy hosting.
      this.pingTimer = setInterval(() => {
        for (const c of this.wss.clients) {
          const ws = c as Live;
          if (ws.isAlive === false) {
            console.warn("[ws] client tidak membalas ping -> ditutup");
            this.opts.onClientEvent?.("timeout", { clients: this.wss.clients.size });
            ws.terminate();
            continue;
          }
          ws.isAlive = false;
          try {
            ws.ping();
          } catch {
            /* socket sudah tertutup */
          }
        }
      }, pingMs);
      this.wss.on("close", () => {
        if (this.pingTimer) clearInterval(this.pingTimer);
      });
    }
  }

  private send(ws: WebSocket, msg: ServerMsg) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  /** Push a message to every connected dashboard. */
  broadcast(msg: ServerMsg) {
    const data = JSON.stringify(msg);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(data);
    }
  }

  /** Jumlah dashboard yang tersambung (untuk /health). */
  get clientCount(): number {
    return this.wss.clients.size;
  }

  close() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.wss.close();
  }
}
