import { describe, expect, it } from "vitest";
import {
  ALERT_DURATION_MS,
  FIVE_MINUTES_MS,
  applyTimerAction,
  createInitialTimerState,
  elapsedAt,
  formatClock,
  getAlertInfo,
  isTimerAction,
  normalizeTimerState,
} from "../src/shared/timer.ts";

describe("timer state", () => {
  it("starts stopped at zero", () => {
    const state = createInitialTimerState();
    expect(state).toEqual({
      running: false,
      startedAt: null,
      accumulatedMs: 0,
      revision: 0,
    });
    expect(elapsedAt(state, 10_000)).toBe(0);
  });

  it("measures elapsed time while running and freezes it on pause", () => {
    const started = applyTimerAction(createInitialTimerState(), "start", 1_000);
    expect(started.running).toBe(true);
    expect(started.startedAt).toBe(1_000);
    expect(started.revision).toBe(1);

    expect(elapsedAt(started, 4_250)).toBe(3_250);

    const paused = applyTimerAction(started, "pause", 4_250);
    expect(paused.running).toBe(false);
    expect(paused.startedAt).toBeNull();
    expect(paused.accumulatedMs).toBe(3_250);
    expect(paused.revision).toBe(2);
    expect(elapsedAt(paused, 99_000)).toBe(3_250);

    const resumed = applyTimerAction(paused, "start", 100_000);
    expect(resumed.accumulatedMs).toBe(3_250);
    expect(resumed.startedAt).toBe(100_000);
    expect(elapsedAt(resumed, 101_500)).toBe(4_750);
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

  it("resets to zero and stops", () => {
    const started = applyTimerAction(createInitialTimerState(), "start", 1_000);
    const reset = applyTimerAction(started, "reset", 2_000);
    expect(reset).toEqual({
      running: false,
      startedAt: null,
      accumulatedMs: 0,
      revision: 2,
    });
    expect(applyTimerAction(reset, "reset", 3_000)).toBe(reset);
  });

  it("validates actions and persisted state", () => {
    expect(isTimerAction("start")).toBe(true);
    expect(isTimerAction("stop")).toBe(false);
    expect(isTimerAction(null)).toBe(false);

    expect(
      normalizeTimerState({
        running: true,
        startedAt: 100,
        accumulatedMs: 50,
        revision: 3,
      }),
    ).toEqual({
      running: true,
      startedAt: 100,
      accumulatedMs: 50,
      revision: 3,
    });
    expect(normalizeTimerState({ running: true, startedAt: null })).toBeNull();
    expect(normalizeTimerState({ running: false, accumulatedMs: -1 })).toBeNull();
    expect(normalizeTimerState("broken")).toBeNull();
  });
});

describe("five-minute alert", () => {
  it("turns on at each five-minute boundary for ten seconds", () => {
    expect(getAlertInfo(FIVE_MINUTES_MS - 1, true).alert).toBe(false);
    expect(getAlertInfo(FIVE_MINUTES_MS, true).alert).toBe(true);
    expect(getAlertInfo(FIVE_MINUTES_MS + ALERT_DURATION_MS - 1, true).alert).toBe(
      true,
    );
    expect(getAlertInfo(FIVE_MINUTES_MS + ALERT_DURATION_MS, true).alert).toBe(
      false,
    );
    expect(getAlertInfo(FIVE_MINUTES_MS * 2, true).alert).toBe(true);
    expect(getAlertInfo(FIVE_MINUTES_MS * 2 + ALERT_DURATION_MS, true).alert).toBe(
      false,
    );
  });

  it("does not turn red when stopped or paused", () => {
    expect(getAlertInfo(FIVE_MINUTES_MS + 1_000, false).alert).toBe(false);
    expect(getAlertInfo(0, true).alert).toBe(false);
  });

  it("reports progress and time until the next alert", () => {
    const halfway = getAlertInfo(FIVE_MINUTES_MS / 2, true);
    expect(halfway.milestone).toBe(0);
    expect(halfway.untilNextMs).toBe(FIVE_MINUTES_MS / 2);
    expect(halfway.cycleProgress).toBe(0.5);

    const atBoundary = getAlertInfo(FIVE_MINUTES_MS, true);
    expect(atBoundary.milestone).toBe(1);
    expect(atBoundary.untilNextMs).toBe(FIVE_MINUTES_MS);
    expect(atBoundary.cycleProgress).toBe(0);
  });
});

describe("formatClock", () => {
  it("formats elapsed milliseconds as MM:SS", () => {
    expect(formatClock(0)).toBe("00:00");
    expect(formatClock(59_999)).toBe("00:59");
    expect(formatClock(60_000)).toBe("01:00");
    expect(formatClock(5 * 60_000 + 9_000)).toBe("05:09");
    expect(formatClock(100 * 60_000)).toBe("100:00");
  });
});
