import { describe, expect, it } from "vitest";
import {
  ALERT_DURATION_MS,
  DEFAULT_DURATION_MS,
  FIVE_MINUTES_MS,
  applySetDuration,
  applyTimerAction,
  applyTimerRequest,
  createInitialTimerState,
  elapsedAt,
  formatClock,
  getCountdownInfo,
  isFinished,
  isTimerAction,
  isValidDuration,
  normalizeTimerState,
  parseTimerRequest,
  remainingAt,
} from "../src/shared/timer.ts";

const MINUTE = 60_000;

describe("countdown state", () => {
  it("starts stopped at the default five-minute duration", () => {
    const state = createInitialTimerState();
    expect(state).toEqual({
      durationMs: DEFAULT_DURATION_MS,
      running: false,
      startedAt: null,
      accumulatedMs: 0,
      revision: 0,
    });
    expect(elapsedAt(state, 10_000)).toBe(0);
    expect(remainingAt(state, 10_000)).toBe(5 * MINUTE);
    expect(isFinished(state)).toBe(false);
  });

  it("counts down while running and freezes on pause", () => {
    const started = applyTimerAction(createInitialTimerState(), "start", 1_000);
    expect(started.running).toBe(true);
    expect(started.startedAt).toBe(1_000);
    expect(started.revision).toBe(1);

    expect(elapsedAt(started, 4_250)).toBe(3_250);
    expect(remainingAt(started, 4_250)).toBe(5 * MINUTE - 3_250);

    const paused = applyTimerAction(started, "pause", 4_250);
    expect(paused.running).toBe(false);
    expect(paused.startedAt).toBeNull();
    expect(paused.accumulatedMs).toBe(3_250);
    expect(paused.revision).toBe(2);
    expect(remainingAt(paused, 99_000)).toBe(5 * MINUTE - 3_250);

    const resumed = applyTimerAction(paused, "start", 100_000);
    expect(resumed.accumulatedMs).toBe(3_250);
    expect(resumed.startedAt).toBe(100_000);
    expect(remainingAt(resumed, 101_500)).toBe(5 * MINUTE - 4_750);
  });

  it("treats duplicate start and pause actions as no-ops", () => {
    const started = applyTimerAction(createInitialTimerState(), "start", 1_000);
    expect(applyTimerAction(started, "start", 2_000)).toBe(started);

    const paused = applyTimerAction(started, "pause", 2_000);
    expect(applyTimerAction(paused, "pause", 3_000)).toBe(paused);
  });

  it("toggles between start and pause", () => {
    const started = applyTimerAction(createInitialTimerState(), "toggle", 1_000);
    expect(started.running).toBe(true);
    const paused = applyTimerAction(started, "toggle", 2_500);
    expect(paused.running).toBe(false);
    expect(paused.accumulatedMs).toBe(1_500);
  });

  it("resets to the configured duration and stops", () => {
    const configured = applySetDuration(
      createInitialTimerState(),
      10 * MINUTE,
    );
    const started = applyTimerAction(configured, "start", 1_000);
    const reset = applyTimerAction(started, "reset", 2_000);
    expect(reset).toEqual({
      durationMs: 10 * MINUTE,
      running: false,
      startedAt: null,
      accumulatedMs: 0,
      revision: 3,
    });
    expect(applyTimerAction(reset, "reset", 3_000)).toBe(reset);
  });

  it("changes duration only while stopped and resets progress", () => {
    const paused = applyTimerAction(
      applyTimerAction(createInitialTimerState(), "start", 1_000),
      "pause",
      2_000,
    );
    const changed = applySetDuration(paused, 15 * MINUTE);
    expect(changed).toMatchObject({
      durationMs: 15 * MINUTE,
      running: false,
      startedAt: null,
      accumulatedMs: 0,
    });
    expect(changed.revision).toBe(paused.revision + 1);

    const running = applyTimerAction(changed, "start", 3_000);
    expect(applySetDuration(running, 30 * MINUTE)).toBe(running);
    expect(applySetDuration(changed, 500)).toBe(changed);
    expect(applySetDuration(changed, 15 * MINUTE)).toBe(changed);
  });

  it("finishes at zero, clamps elapsed, and restarts from the full duration", () => {
    const started = applyTimerAction(createInitialTimerState(), "start", 0);
    const finished = applyTimerAction(started, "pause", 5 * MINUTE + 2_000);
    expect(finished.running).toBe(false);
    expect(finished.accumulatedMs).toBe(5 * MINUTE);
    expect(remainingAt(finished, 999_999)).toBe(0);
    expect(isFinished(finished)).toBe(true);

    const restarted = applyTimerAction(finished, "start", 1_000_000);
    expect(restarted.running).toBe(true);
    expect(restarted.accumulatedMs).toBe(0);
    expect(restarted.startedAt).toBe(1_000_000);
    expect(remainingAt(restarted, 1_000_000)).toBe(5 * MINUTE);
  });

  it("validates actions, requests, and persisted state", () => {
    expect(isTimerAction("start")).toBe(true);
    expect(isTimerAction("setDuration")).toBe(false);
    expect(isValidDuration(60_000)).toBe(true);
    expect(isValidDuration(999)).toBe(false);

    expect(parseTimerRequest({ action: "toggle" })).toEqual({
      action: "toggle",
    });
    expect(
      parseTimerRequest({ action: "setDuration", durationMs: 10 * MINUTE }),
    ).toEqual({ action: "setDuration", durationMs: 10 * MINUTE });
    expect(
      parseTimerRequest({ action: "setDuration", durationMs: 0 }),
    ).toBeNull();
    expect(parseTimerRequest({ action: "explode" })).toBeNull();

    const valid = {
      durationMs: 10 * MINUTE,
      running: true,
      startedAt: 100,
      accumulatedMs: 50,
      revision: 3,
    };
    expect(normalizeTimerState(valid)).toEqual(valid);
    expect(
      normalizeTimerState({
        ...valid,
        running: false,
        startedAt: null,
        accumulatedMs: 999_999,
      })?.accumulatedMs,
    ).toBe(10 * MINUTE);
    expect(
      normalizeTimerState({
        running: false,
        startedAt: null,
        accumulatedMs: 0,
        revision: 0,
      }),
    ).toBeNull();
    expect(
      normalizeTimerState({ ...valid, running: true, startedAt: null }),
    ).toBeNull();
    expect(normalizeTimerState("broken")).toBeNull();

    const state = createInitialTimerState();
    expect(
      applyTimerRequest(
        state,
        { action: "setDuration", durationMs: 15 * MINUTE },
        0,
      ).durationMs,
    ).toBe(15 * MINUTE);
  });
});

describe("countdown alerts", () => {
  const duration = 15 * MINUTE;

  function stateWithDuration(durationMs = duration) {
    return applySetDuration(createInitialTimerState(), durationMs);
  }

  it("schedules periodic red alerts every five minutes while time remains", () => {
    const state = applyTimerAction(stateWithDuration(), "start", 0);

    const start = getCountdownInfo(state, 0);
    expect(start).toMatchObject({
      alert: false,
      kind: "none",
      remainingMs: duration,
      nextAlertInMs: FIVE_MINUTES_MS,
      meterProgress: 0,
    });

    const justBefore = getCountdownInfo(state, FIVE_MINUTES_MS - 500);
    expect(justBefore.kind).toBe("none");
    expect(justBefore.nextAlertInMs).toBe(500);

    const boundary = getCountdownInfo(state, FIVE_MINUTES_MS);
    expect(boundary).toMatchObject({
      alert: true,
      kind: "periodic",
      milestone: 1,
      remainingMs: 10 * MINUTE,
      nextAlertInMs: FIVE_MINUTES_MS,
      meterProgress: 0,
    });

    expect(
      getCountdownInfo(state, FIVE_MINUTES_MS + ALERT_DURATION_MS - 1).kind,
    ).toBe("periodic");
    expect(
      getCountdownInfo(state, FIVE_MINUTES_MS + ALERT_DURATION_MS),
    ).toMatchObject({
      alert: false,
      kind: "none",
    });
  });

  it("turns red continuously when time is up", () => {
    const state = applyTimerAction(stateWithDuration(), "start", 0);

    const almost = getCountdownInfo(state, duration - 1_000);
    expect(almost.kind).toBe("none");
    expect(almost.nextAlertInMs).toBe(1_000);
    expect(almost.meterProgress).toBeGreaterThan(0.9);

    const timeUp = getCountdownInfo(state, duration);
    expect(timeUp).toMatchObject({
      alert: true,
      kind: "timeup",
      remainingMs: 0,
      nextAlertInMs: 0,
      meterProgress: 1,
    });
    expect(getCountdownInfo(state, duration + 60_000).kind).toBe("timeup");
  });

  it("does not use the short periodic alert when the duration is five minutes", () => {
    const state = applyTimerAction(
      stateWithDuration(5 * MINUTE),
      "start",
      0,
    );
    expect(getCountdownInfo(state, FIVE_MINUTES_MS - 1).kind).toBe("none");
    expect(getCountdownInfo(state, FIVE_MINUTES_MS).kind).toBe("timeup");
  });

  it("uses the time-up boundary as the next red alert when less than five minutes remain", () => {
    const state = applyTimerAction(stateWithDuration(7 * MINUTE), "start", 0);
    const alert = getCountdownInfo(state, FIVE_MINUTES_MS + 5_000);
    expect(alert).toMatchObject({
      alert: true,
      kind: "periodic",
      remainingMs: 2 * MINUTE - 5_000,
      nextAlertInMs: 2 * MINUTE - 5_000,
    });
    expect(alert.meterProgress).toBeCloseTo(5_000 / (2 * MINUTE), 5);

    const short = applyTimerAction(
      stateWithDuration(3 * MINUTE),
      "start",
      0,
    );
    expect(getCountdownInfo(short, 90_000)).toMatchObject({
      kind: "none",
      nextAlertInMs: 90_000,
      meterProgress: 0.5,
    });
  });

  it("does not turn red while paused", () => {
    const paused = applyTimerAction(
      applyTimerAction(stateWithDuration(), "start", 0),
      "pause",
      FIVE_MINUTES_MS + 1_000,
    );
    const info = getCountdownInfo(paused, 10 * MINUTE);
    expect(info.kind).toBe("none");
    expect(info.nextAlertInMs).toBe(FIVE_MINUTES_MS - 1_000);
  });
});

describe("formatClock", () => {
  it("formats milliseconds as MM:SS", () => {
    expect(formatClock(0)).toBe("00:00");
    expect(formatClock(59_999)).toBe("00:59");
    expect(formatClock(60_000)).toBe("01:00");
    expect(formatClock(5 * 60_000 + 9_000)).toBe("05:09");
    expect(formatClock(100 * 60_000)).toBe("100:00");
  });
});
