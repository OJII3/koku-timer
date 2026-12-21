export const FIVE_MINUTES_MS = 5 * 60 * 1000;
export const ALERT_DURATION_MS = 10 * 1000;

export const TIMER_ACTIONS = ["start", "pause", "toggle", "reset"] as const;

export type TimerAction = (typeof TIMER_ACTIONS)[number];

export interface TimerState {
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
  | { type: "action"; action: TimerAction }
  | { type: "ping"; t: number };

export interface AlertInfo {
  alert: boolean;
  milestone: number;
  untilNextMs: number;
  cycleProgress: number;
}

export function createInitialTimerState(): TimerState {
  return {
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

export function normalizeTimerState(value: unknown): TimerState | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Partial<TimerState>;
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
  return {
    running: candidate.running,
    startedAt: candidate.running ? (candidate.startedAt as number) : null,
    accumulatedMs: candidate.accumulatedMs,
    revision: candidate.revision,
  };
}

export function elapsedAt(state: TimerState, nowMs: number): number {
  const base = Math.max(0, state.accumulatedMs);
  if (!state.running || state.startedAt === null) return base;
  return base + Math.max(0, nowMs - state.startedAt);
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
        running: true,
        startedAt: nowMs,
        accumulatedMs: state.accumulatedMs,
        revision: state.revision + 1,
      };
    case "pause":
      if (!state.running) return state;
      return {
        running: false,
        startedAt: null,
        accumulatedMs: elapsedAt(state, nowMs),
        revision: state.revision + 1,
      };
    case "toggle":
      return applyTimerAction(state, state.running ? "pause" : "start", nowMs);
    case "reset":
      if (!state.running && state.accumulatedMs === 0) return state;
      return {
        ...createInitialTimerState(),
        revision: state.revision + 1,
      };
  }
}

export function getAlertInfo(elapsedMs: number, running: boolean): AlertInfo {
  const safeElapsed = Math.max(0, elapsedMs);
  const milestone = Math.floor(safeElapsed / FIVE_MINUTES_MS);
  const cycleMs = safeElapsed - milestone * FIVE_MINUTES_MS;
  return {
    alert: running && milestone >= 1 && cycleMs < ALERT_DURATION_MS,
    milestone,
    untilNextMs: FIVE_MINUTES_MS - cycleMs,
    cycleProgress: cycleMs / FIVE_MINUTES_MS,
  };
}

export function formatClock(elapsedMs: number): string {
  const totalSeconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
