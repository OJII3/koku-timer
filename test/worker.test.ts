import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DURATION_MS,
  type ServerMessage,
  type SnapshotMessage,
  type TimerAction,
  type TimerRequest,
} from "../src/shared/timer.ts";

const ORIGIN = "https://koku.test";
const MINUTE = 60_000;

async function call(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
}

async function postRequest(request: TimerRequest): Promise<Response> {
  return call("/api/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify(request),
  });
}

async function postAction(action: TimerAction): Promise<Response> {
  return postRequest({ action });
}

async function readSnapshot(response: Response): Promise<SnapshotMessage> {
  return (await response.json()) as SnapshotMessage;
}

interface TestSocket {
  socket: WebSocket;
  waitFor(
    predicate?: (message: ServerMessage) => boolean,
  ): Promise<ServerMessage>;
}

interface Waiter {
  predicate: (message: ServerMessage) => boolean;
  resolve: (message: ServerMessage) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

async function openSocket(): Promise<TestSocket> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/api/ws`, {
      headers: { Upgrade: "websocket", Origin: ORIGIN },
    }),
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error("WebSocket upgrade did not return a socket");

  const queue: ServerMessage[] = [];
  const waiters: Waiter[] = [];

  socket.addEventListener("message", (event: MessageEvent) => {
    const message = JSON.parse(String(event.data)) as ServerMessage;
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index === -1) {
      queue.push(message);
      return;
    }
    const [waiter] = waiters.splice(index, 1);
    clearTimeout(waiter.timeout);
    waiter.resolve(message);
  });

  socket.accept();

  return {
    socket,
    waitFor(predicate = () => true) {
      const index = queue.findIndex((message) => predicate(message));
      if (index !== -1) {
        const [message] = queue.splice(index, 1);
        return Promise.resolve(message);
      }
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          predicate,
          resolve,
          reject,
          timeout: setTimeout(() => {
            const waiterIndex = waiters.indexOf(waiter);
            if (waiterIndex !== -1) waiters.splice(waiterIndex, 1);
            reject(new Error("Timed out waiting for a WebSocket message"));
          }, 3_000),
        };
        waiters.push(waiter);
      });
    },
  };
}

beforeEach(async () => {
  await postAction("reset");
  const current = await readSnapshot(await call("/api/state"));
  if (current.state.durationMs !== DEFAULT_DURATION_MS) {
    await postRequest({
      action: "setDuration",
      durationMs: DEFAULT_DURATION_MS,
    });
  }
});

const sockets: WebSocket[] = [];

afterEach(() => {
  for (const socket of sockets.splice(0)) {
    try {
      socket.close(1000, "test finished");
    } catch {
      // Already closed.
    }
  }
});

describe("timer API", () => {
  it("returns the shared state and applies actions", async () => {
    const initialResponse = await call("/api/state");
    expect(initialResponse.status).toBe(200);
    expect(initialResponse.headers.get("Cache-Control")).toBe("no-store");
    const initial = await readSnapshot(initialResponse);
    expect(initial.state).toEqual({
      durationMs: DEFAULT_DURATION_MS,
      running: false,
      startedAt: null,
      accumulatedMs: 0,
      revision: initial.state.revision,
    });
    expect(typeof initial.serverNow).toBe("number");

    const startResponse = await postAction("start");
    expect(startResponse.status).toBe(200);
    const started = await readSnapshot(startResponse);
    expect(started.state.running).toBe(true);
    expect(started.state.startedAt).toBeTypeOf("number");

    await new Promise((resolve) => setTimeout(resolve, 25));

    const pauseResponse = await postAction("pause");
    const paused = await readSnapshot(pauseResponse);
    expect(paused.state.running).toBe(false);
    expect(paused.state.startedAt).toBeNull();
    expect(paused.state.accumulatedMs).toBeGreaterThan(0);
    expect(paused.state.revision).toBeGreaterThan(started.state.revision);

    const resetResponse = await postAction("reset");
    const reset = await readSnapshot(resetResponse);
    expect(reset.state.running).toBe(false);
    expect(reset.state.accumulatedMs).toBe(0);
    expect(reset.state.durationMs).toBe(DEFAULT_DURATION_MS);
    expect(reset.state.revision).toBeGreaterThan(paused.state.revision);
  });

  it("changes the countdown duration and finishes automatically at zero", async () => {
    const changedResponse = await postRequest({
      action: "setDuration",
      durationMs: 15 * MINUTE,
    });
    expect(changedResponse.status).toBe(200);
    const changed = await readSnapshot(changedResponse);
    expect(changed.state).toMatchObject({
      durationMs: 15 * MINUTE,
      running: false,
      accumulatedMs: 0,
    });

    const runningResponse = await postAction("start");
    const running = await readSnapshot(runningResponse);
    expect(running.state.running).toBe(true);
    const locked = await readSnapshot(
      await postRequest({ action: "setDuration", durationMs: 30 * MINUTE }),
    );
    expect(locked.state.durationMs).toBe(15 * MINUTE);
    expect(locked.state.running).toBe(true);

    const stopped = await readSnapshot(await postAction("reset"));
    expect(stopped.state.durationMs).toBe(15 * MINUTE);

    const configured = await readSnapshot(
      await postRequest({ action: "setDuration", durationMs: 1_000 }),
    );
    expect(configured.state.durationMs).toBe(1_000);
    const shortStarted = await readSnapshot(await postAction("start"));
    expect(shortStarted.state.running).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 1_400));
    const finished = await readSnapshot(await call("/api/state"));
    expect(finished.state.running).toBe(false);
    expect(finished.state.startedAt).toBeNull();
    expect(finished.state.accumulatedMs).toBe(1_000);
    expect(finished.state.revision).toBeGreaterThan(shortStarted.state.revision);
  });

  it("rejects malformed requests", async () => {
    expect((await call("/api/unknown")).status).toBe(404);
    expect((await call("/api/action")).status).toBe(405);
    expect((await call("/api/state", { method: "POST" })).status).toBe(405);
    expect((await call("/api/ws")).status).toBe(426);

    const invalidJson = await call("/api/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(invalidJson.status).toBe(400);

    const invalidAction = await call("/api/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "explode" }),
    });
    expect(invalidAction.status).toBe(400);

    const invalidDuration = await call("/api/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setDuration", durationMs: 0 }),
    });
    expect(invalidDuration.status).toBe(400);
  });

  it("rejects cross-origin and non-JSON writes", async () => {
    const crossOrigin = await call("/api/action", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ action: "reset" }),
    });
    expect(crossOrigin.status).toBe(403);

    const crossOriginSocket = await exports.default.fetch(
      new Request(`${ORIGIN}/api/ws`, {
        headers: { Upgrade: "websocket", Origin: "https://evil.example" },
      }),
    );
    expect(crossOriginSocket.status).toBe(403);

    const plainText = await call("/api/action", {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: ORIGIN },
      body: JSON.stringify({ action: "reset" }),
    });
    expect(plainText.status).toBe(415);

    const noContentType = await call("/api/action", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: JSON.stringify({ action: "reset" }),
    });
    expect(noContentType.status).toBe(415);

    const sameOrigin = await postAction("reset");
    expect(sameOrigin.status).toBe(200);
  });
});

describe("realtime sync", () => {
  it("broadcasts state and presence to every connected device", async () => {
    const first = await openSocket();
    sockets.push(first.socket);
    const firstInitial = (await first.waitFor(
      (message) => message.type === "snapshot" && message.viewers === 1,
    )) as SnapshotMessage;
    expect(firstInitial.state.running).toBe(false);

    const second = await openSocket();
    sockets.push(second.socket);
    const secondInitial = (await second.waitFor(
      (message) => message.type === "snapshot",
    )) as SnapshotMessage;
    expect(secondInitial.viewers).toBe(2);
    await first.waitFor(
      (message) => message.type === "snapshot" && message.viewers === 2,
    );

    first.socket.send(
      JSON.stringify({
        type: "action",
        action: "setDuration",
        durationMs: 10 * MINUTE,
      }),
    );
    const [firstConfigured, secondConfigured] = (await Promise.all([
      first.waitFor(
        (message) =>
          message.type === "snapshot" && message.state.durationMs === 10 * MINUTE,
      ),
      second.waitFor(
        (message) =>
          message.type === "snapshot" && message.state.durationMs === 10 * MINUTE,
      ),
    ])) as SnapshotMessage[];
    expect(firstConfigured.state.running).toBe(false);
    expect(secondConfigured.state.accumulatedMs).toBe(0);

    const startResponse = await postAction("start");
    expect(startResponse.status).toBe(200);
    const [firstStarted, secondStarted] = (await Promise.all([
      first.waitFor(
        (message) => message.type === "snapshot" && message.state.running,
      ),
      second.waitFor(
        (message) => message.type === "snapshot" && message.state.running,
      ),
    ])) as SnapshotMessage[];
    expect(firstStarted.state.startedAt).toBe(secondStarted.state.startedAt);
    expect(firstStarted.serverNow).toBeTypeOf("number");

    second.socket.send(JSON.stringify({ type: "action", action: "pause" }));
    const paused = (await first.waitFor(
      (message) => message.type === "snapshot" && !message.state.running,
    )) as SnapshotMessage;
    expect(paused.state.accumulatedMs).toBeGreaterThanOrEqual(0);

    first.socket.send(JSON.stringify({ type: "ping", t: 12345 }));
    const pong = await first.waitFor((message) => message.type === "pong");
    expect(pong).toMatchObject({ type: "pong", t: 12345 });
    if (pong.type === "pong") {
      expect(pong.serverNow).toBeTypeOf("number");
    }

    second.socket.close(1000, "bye");
    await first.waitFor(
      (message) => message.type === "snapshot" && message.viewers === 1,
    );
  });

  it("ignores malformed socket frames and keeps serving valid messages", async () => {
    const client = await openSocket();
    sockets.push(client.socket);
    await client.waitFor((message) => message.type === "snapshot");

    client.socket.send("not json");
    client.socket.send(JSON.stringify({ type: "action", action: "explode" }));
    client.socket.send(
      JSON.stringify({ type: "action", action: "setDuration", durationMs: 0 }),
    );
    client.socket.send(JSON.stringify({ type: "ping", t: "not-a-number" }));
    client.socket.send(JSON.stringify({ type: "ping", t: 54321 }));

    const pong = await client.waitFor((message) => message.type === "pong");
    expect(pong).toMatchObject({ type: "pong", t: 54321 });
  });
});
