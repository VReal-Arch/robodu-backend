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
}

type Live = WebSocket & { isAlive?: boolean };

export class WsHub {
  private wss: WebSocketServer;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private opts: Options) {
    this.wss = new WebSocketServer({ server: opts.server, path: "/ws" });

    this.wss.on("connection", (raw) => {
      const ws = raw as Live;
      ws.isAlive = true;
      console.log(`[ws] client connected (${this.wss.clients.size} aktif)`);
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

      ws.on("close", () => console.log(`[ws] client disconnected (${this.wss.clients.size} aktif)`));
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
