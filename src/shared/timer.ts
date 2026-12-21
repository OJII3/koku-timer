export const FIVE_MINUTES_MS = 5 * 60 * 1000;
export const ALERT_DURATION_MS = 10 * 1000;
export const DEFAULT_DURATION_MS = 5 * 60 * 1000;
export const MIN_DURATION_MS = 1_000;
export const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
export const DURATION_PRESETS_MINUTES = [5, 10, 15, 25, 30, 45, 60] as const;

export const TIMER_ACTIONS = ["start", "pause", "toggle", "reset"] as const;

export type TimerAction = (typeof TIMER_ACTIONS)[number];

export type TimerRequest =
  | { action: TimerAction }
  | { action: "setDuration"; durationMs: number };

export interface TimerState {
  durationMs: number;
  running: boolean;
  startedAt: number | null;
  accumulatedMs: number;
  revision: number;
}

export interface TimerSnapshot {
  state: TimerState;
  serverNow: number;
  viewers: number;
}

export type SnapshotMessage = TimerSnapshot & { type: "snapshot" };

export interface PongMessage {
  type: "pong";
  t: number;
  serverNow: number;
}

export type ServerMessage = SnapshotMessage | PongMessage;

export type ClientMessage =
  | ({ type: "action" } & TimerRequest)
  | { type: "ping"; t: number };

export type AlertKind = "none" | "periodic" | "timeup";

export interface CountdownInfo {
  alert: boolean;
  kind: AlertKind;
  milestone: number;
  remainingMs: number;
  nextAlertInMs: number;
  meterProgress: number;
}

export function createInitialTimerState(
  durationMs: number = DEFAULT_DURATION_MS,
): TimerState {
  return {
    durationMs,
    running: false,
    startedAt: null,
    accumulatedMs: 0,
    revision: 0,
  };
}

export function isTimerAction(value: unknown): value is TimerAction {
  return (
    typeof value === "string" &&
    (TIMER_ACTIONS as readonly string[]).includes(value)
  );
}

export function isValidDuration(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_DURATION_MS &&
    value <= MAX_DURATION_MS
  );
}

export function parseTimerRequest(value: unknown): TimerRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { action?: unknown; durationMs?: unknown };
  if (isTimerAction(candidate.action)) {
    return { action: candidate.action };
  }
  if (
    candidate.action === "setDuration" &&
    isValidDuration(candidate.durationMs)
  ) {
    return {
      action: "setDuration",
      durationMs: Math.round(candidate.durationMs),
    };
  }
  return null;
}

export function normalizeTimerState(value: unknown): TimerState | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Partial<TimerState>;
  if (!isValidDuration(candidate.durationMs)) return null;
  if (typeof candidate.running !== "boolean") return null;
  if (
    typeof candidate.accumulatedMs !== "number" ||
    !Number.isFinite(candidate.accumulatedMs) ||
    candidate.accumulatedMs < 0
  ) {
    return null;
  }
  if (
    typeof candidate.revision !== "number" ||
    !Number.isFinite(candidate.revision) ||
    candidate.revision < 0
  ) {
    return null;
  }
  if (candidate.startedAt !== null && candidate.startedAt !== undefined) {
    if (
      typeof candidate.startedAt !== "number" ||
      !Number.isFinite(candidate.startedAt)
    ) {
      return null;
    }
  }
  if (candidate.running && typeof candidate.startedAt !== "number") {
    return null;
  }

  const durationMs = Math.round(candidate.durationMs);
  return {
    durationMs,
    running: candidate.running,
    startedAt: candidate.running ? (candidate.startedAt as number) : null,
    accumulatedMs: Math.min(
      durationMs,
      Math.round(candidate.accumulatedMs),
    ),
    revision: candidate.revision,
  };
}

export function elapsedAt(state: TimerState, nowMs: number): number {
  const base = Math.max(0, state.accumulatedMs);
  if (!state.running || state.startedAt === null) return base;
  return base + Math.max(0, nowMs - state.startedAt);
}

export function remainingAt(state: TimerState, nowMs: number): number {
  return Math.max(0, state.durationMs - elapsedAt(state, nowMs));
}

export function isFinished(state: TimerState): boolean {
  return !state.running && state.accumulatedMs >= state.durationMs;
}

export function applyTimerAction(
  state: TimerState,
  action: TimerAction,
  nowMs: number,
): TimerState {
  switch (action) {
    case "start":
      if (state.running) return state;
      return {
        ...state,
        running: true,
        startedAt: nowMs,
        accumulatedMs:
          state.accumulatedMs >= state.durationMs ? 0 : state.accumulatedMs,
        revision: state.revision + 1,
      };
    case "pause":
      if (!state.running) return state;
      return {
        ...state,
        running: false,
        startedAt: null,
        accumulatedMs: Math.min(state.durationMs, elapsedAt(state, nowMs)),
        revision: state.revision + 1,
      };
    case "toggle":
      return applyTimerAction(state, state.running ? "pause" : "start", nowMs);
    case "reset":
      if (!state.running && state.accumulatedMs === 0) return state;
      return {
        ...state,
        running: false,
        startedAt: null,
        accumulatedMs: 0,
        revision: state.revision + 1,
      };
  }
}

export function applySetDuration(
  state: TimerState,
  durationMs: number,
): TimerState {
  if (state.running || !isValidDuration(durationMs)) return state;
  const nextDurationMs = Math.round(durationMs);
  if (
    state.durationMs === nextDurationMs &&
    !state.running &&
    state.accumulatedMs === 0
  ) {
    return state;
  }
  return {
    durationMs: nextDurationMs,
    running: false,
    startedAt: null,
    accumulatedMs: 0,
    revision: state.revision + 1,
  };
}

export function applyTimerRequest(
  state: TimerState,
  request: TimerRequest,
  nowMs: number,
): TimerState {
  if (request.action === "setDuration") {
    return applySetDuration(state, request.durationMs);
  }
  return applyTimerAction(state, request.action, nowMs);
}

export function getCountdownInfo(
  state: TimerState,
  nowMs: number,
): CountdownInfo {
  const elapsed = elapsedAt(state, nowMs);
  const durationMs = state.durationMs;
  const timeUp = elapsed >= durationMs;
  const remainingMs = Math.max(0, durationMs - elapsed);
  const milestone = Math.floor(elapsed / FIVE_MINUTES_MS);
  const cycleMs = elapsed - milestone * FIVE_MINUTES_MS;
  const periodic =
    state.running &&
    !timeUp &&
    milestone >= 1 &&
    cycleMs < ALERT_DURATION_MS;

  const kind: AlertKind = timeUp ? "timeup" : periodic ? "periodic" : "none";

  let nextAlertAt = durationMs;
  let previousAlertAt = Math.min(milestone * FIVE_MINUTES_MS, durationMs);

  if (!timeUp) {
    const nextFive = (milestone + 1) * FIVE_MINUTES_MS;
    if (nextFive < durationMs) {
      nextAlertAt = nextFive;
      previousAlertAt = nextFive - FIVE_MINUTES_MS;
    } else {
      nextAlertAt = durationMs;
      previousAlertAt = Math.min(milestone * FIVE_MINUTES_MS, durationMs);
    }
  }

  const nextAlertInMs = Math.max(0, nextAlertAt - elapsed);
  const span = Math.max(1, nextAlertAt - previousAlertAt);
  const meterProgress = timeUp
    ? 1
    : Math.min(1, Math.max(0, (elapsed - previousAlertAt) / span));

  return {
    alert: kind !== "none",
    kind,
    milestone,
    remainingMs,
    nextAlertInMs,
    meterProgress,
  };
}

export function formatClock(elapsedMs: number): string {
  const totalSeconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
