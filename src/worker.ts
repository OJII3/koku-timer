import { DurableObject } from "cloudflare:workers";
import {
  applyTimerRequest,
  createInitialTimerState,
  elapsedAt,
  normalizeTimerState,
  parseTimerRequest,
  type ClientMessage,
  type PongMessage,
  type SnapshotMessage,
  type TimerRequest,
  type TimerSnapshot,
  type TimerState,
} from "./shared/timer.ts";

const ROOM_NAME = "main";
const STORAGE_KEY = "timer-state";
const ACTION_LIMIT_PER_SECOND = 20;

function json(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function isSameOriginRequest(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get("Content-Type");
  if (contentType === null) return false;
  return contentType.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function normalizeCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code < 5000)) return code;
  return 1000;
}

export class TimerRoom extends DurableObject {
  private timerState: TimerState | null = null;
  private actionTimes: number[] = [];

  private takeActionSlot(): boolean {
    const now = Date.now();
    this.actionTimes = this.actionTimes.filter((time) => now - time < 1_000);
    if (this.actionTimes.length >= ACTION_LIMIT_PER_SECOND) return false;
    this.actionTimes.push(now);
    return true;
  }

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

  private async syncAlarm(state: TimerState): Promise<void> {
    if (!state.running || state.startedAt === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const deadline =
      state.startedAt + Math.max(0, state.durationMs - state.accumulatedMs);
    await this.ctx.storage.setAlarm(deadline);
  }

  private async applyRequest(request: TimerRequest): Promise<void> {
    const current = await this.readState();
    const next = applyTimerRequest(current, request, Date.now());
    if (next !== current) {
      this.timerState = next;
      await this.ctx.storage.put(STORAGE_KEY, next);
      await this.syncAlarm(next);
    } else if (request.action === "start") {
      await this.syncAlarm(current);
    }
    await this.broadcast();
  }

  async alarm(): Promise<void> {
    const current = await this.readState();
    if (!current.running || current.startedAt === null) return;

    const now = Date.now();
    if (elapsedAt(current, now) < current.durationMs) {
      await this.syncAlarm(current);
      return;
    }

    const finished: TimerState = {
      ...current,
      running: false,
      startedAt: null,
      accumulatedMs: current.durationMs,
      revision: current.revision + 1,
    };
    this.timerState = finished;
    await this.ctx.storage.put(STORAGE_KEY, finished);
    await this.ctx.storage.deleteAlarm();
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
      const timerRequest = parseTimerRequest(body);
      if (!timerRequest) {
        return json({ error: "invalid_request" }, 400);
      }
      if (!this.takeActionSlot()) {
        return json({ error: "rate_limited" }, 429, { "Retry-After": "1" });
      }
      await this.applyRequest(timerRequest);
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

    if (incoming.type === "action") {
      const timerRequest = parseTimerRequest(incoming);
      if (timerRequest && this.takeActionSlot()) {
        await this.applyRequest(timerRequest);
      }
    }
  }

  async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    try {
      const safeCode = normalizeCloseCode(code);
      if (safeCode === code) {
        socket.close(safeCode, reason);
      } else {
        socket.close(1000);
      }
    } catch {
      try {
        socket.close();
      } catch {
        // The runtime may already have closed the socket.
      }
    } finally {
      await this.broadcast();
    }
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
      if (!isSameOriginRequest(request)) {
        return json({ error: "forbidden_origin" }, 403);
      }
      if (!hasJsonContentType(request)) {
        return json({ error: "unsupported_media_type" }, 415);
      }
      return ctx.exports.TimerRoom.getByName(ROOM_NAME).fetch(request);
    }

    if (url.pathname === "/api/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "upgrade_required" }, 426);
      }
      if (!isSameOriginRequest(request)) {
        return json({ error: "forbidden_origin" }, 403);
      }
      return ctx.exports.TimerRoom.getByName(ROOM_NAME).fetch(request);
    }

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler;
