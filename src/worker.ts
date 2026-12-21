import { DurableObject } from "cloudflare:workers";
import {
  applyTimerAction,
  createInitialTimerState,
  isTimerAction,
  normalizeTimerState,
  type ClientMessage,
  type PongMessage,
  type SnapshotMessage,
  type TimerAction,
  type TimerSnapshot,
  type TimerState,
} from "./shared/timer.ts";

const ROOM_NAME = "main";
const STORAGE_KEY = "timer-state";

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export class TimerRoom extends DurableObject {
  private timerState: TimerState | null = null;

  private async readState(): Promise<TimerState> {
    if (this.timerState) return this.timerState;
    const stored = await this.ctx.storage.get<unknown>(STORAGE_KEY);
    this.timerState = normalizeTimerState(stored) ?? createInitialTimerState();
    return this.timerState;
  }

  private openSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === 1);
  }

  private snapshot(state: TimerState): SnapshotMessage {
    return {
      type: "snapshot",
      state,
      serverNow: Date.now(),
      viewers: this.openSockets().length,
    };
  }

  private async broadcast(): Promise<void> {
    const state = await this.readState();
    const payload = JSON.stringify(this.snapshot(state));
    for (const socket of this.openSockets()) {
      try {
        socket.send(payload);
      } catch {
        // The socket may have closed between listing and sending.
      }
    }
  }

  private async applyAction(action: TimerAction): Promise<void> {
    const current = await this.readState();
    const next = applyTimerAction(current, action, Date.now());
    if (next !== current) {
      this.timerState = next;
      await this.ctx.storage.put(STORAGE_KEY, next);
    }
    await this.broadcast();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/state") {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405);
      }
      const state = await this.readState();
      return json(this.snapshot(state) satisfies TimerSnapshot);
    }

    if (url.pathname === "/api/action") {
      if (request.method !== "POST") {
        return json({ error: "method_not_allowed" }, 405);
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      const action =
        typeof body === "object" && body !== null
          ? (body as { action?: unknown }).action
          : undefined;
      if (!isTimerAction(action)) {
        return json({ error: "invalid_action" }, 400);
      }
      await this.applyAction(action);
      const state = await this.readState();
      return json(this.snapshot(state));
    }

    if (url.pathname === "/api/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "upgrade_required" }, 426);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      await this.broadcast();
      return new Response(null, { status: 101, webSocket: client });
    }

    return json({ error: "not_found" }, 404);
  }

  async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (typeof message !== "string") return;

    let data: unknown;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    if (typeof data !== "object" || data === null) return;

    const incoming = data as Partial<ClientMessage> & { type?: unknown };

    if (
      incoming.type === "ping" &&
      typeof incoming.t === "number" &&
      Number.isFinite(incoming.t)
    ) {
      const pong: PongMessage = {
        type: "pong",
        t: incoming.t,
        serverNow: Date.now(),
      };
      try {
        socket.send(JSON.stringify(pong));
      } catch {
        // Ignore a socket that closed while handling the ping.
      }
      return;
    }

    if (incoming.type === "action" && isTimerAction(incoming.action)) {
      await this.applyAction(incoming.action);
    }
  }

  async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    if (
      code >= 1000 &&
      code < 5000 &&
      ![1004, 1005, 1006, 1015].includes(code)
    ) {
      socket.close(code, reason);
    } else {
      socket.close();
    }
    await this.broadcast();
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    try {
      socket.close(1011, "socket error");
    } catch {
      // The runtime may already have closed the socket.
    }
    await this.broadcast();
  }
}

export default {
  async fetch(request, _env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/state") {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405);
      }
      return ctx.exports.TimerRoom.getByName(ROOM_NAME).fetch(request);
    }

    if (url.pathname === "/api/action") {
      if (request.method !== "POST") {
        return json({ error: "method_not_allowed" }, 405);
      }
      return ctx.exports.TimerRoom.getByName(ROOM_NAME).fetch(request);
    }

    if (url.pathname === "/api/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "upgrade_required" }, 426);
      }
      return ctx.exports.TimerRoom.getByName(ROOM_NAME).fetch(request);
    }

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler;
