import "@fontsource/barlow-semi-condensed/latin-600.css";
import "@fontsource/barlow-semi-condensed/latin-700.css";
import "@fontsource/zen-kaku-gothic-new/japanese-700.css";
import "@fontsource/zen-kaku-gothic-new/japanese-900.css";
import "./styles.css";
import {
  DURATION_PRESETS_MINUTES,
  formatClock,
  getCountdownInfo,
  isFinished,
  type AlertKind,
  type ClientMessage,
  type ServerMessage,
  type SnapshotMessage,
  type TimerRequest,
  type TimerState,
} from "../shared/timer.ts";

type Connection = "connecting" | "online" | "offline";

function byId<T extends Element>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as unknown as T;
}

const app = byId<HTMLDivElement>("app");
const clock = byId<HTMLDivElement>("clock");
const clockText = byId<HTMLSpanElement>("clock-text");
const phaseLabel = byId<HTMLSpanElement>("phase-label");
const alertBadge = byId<HTMLSpanElement>("alert-badge");
const durationButton = byId<HTMLButtonElement>("duration-button");
const durationLabel = byId<HTMLElement>("duration-label");
const meter = byId<HTMLDivElement>("meter");
const meterFill = byId<HTMLDivElement>("meter-fill");
const ruleLabel = byId<HTMLSpanElement>("rule-label");
const nextAlertLabel = byId<HTMLSpanElement>("next-alert-label");
const nextAlertTime = byId<HTMLElement>("next-alert-time");
const statusLabel = byId<HTMLSpanElement>("status-label");
const statusViewers = byId<HTMLSpanElement>("status-viewers");
const soundButton = byId<HTMLButtonElement>("sound-button");
const soundOnIcon = soundButton.querySelector<SVGElement>(".icon--sound-on");
const soundOffIcon = soundButton.querySelector<SVGElement>(".icon--sound-off");
const fullscreenButton = byId<HTMLButtonElement>("fullscreen-button");
const fullscreenEnterIcon = fullscreenButton.querySelector<SVGElement>(
  ".icon--fullscreen-enter",
);
const fullscreenExitIcon = fullscreenButton.querySelector<SVGElement>(
  ".icon--fullscreen-exit",
);
const toggleButton = byId<HTMLButtonElement>("toggle-button");
const toggleLabel = byId<HTMLSpanElement>("toggle-label");
const iconPlay = byId<SVGElement>("icon-play");
const iconPause = byId<SVGElement>("icon-pause");
const resetButton = byId<HTMLButtonElement>("reset-button");
const resetDialog = byId<HTMLDialogElement>("reset-dialog");
const durationDialog = byId<HTMLDialogElement>("duration-dialog");
const presetGrid = byId<HTMLDivElement>("preset-grid");
const durationCancel = byId<HTMLButtonElement>("duration-cancel");

const SOUND_STORAGE_KEY = "koku-timer:sound";
const PING_INTERVAL_MS = 20_000;
const ACTION_TIMEOUT_MS = 4_000;

let snapshot: TimerState | null = null;
let offsetMs = 0;
let viewers = 0;
let connection: Connection = "connecting";
let pending = false;

let socket: WebSocket | null = null;
let reconnectTimer: number | undefined;
let reconnectAttempt = 0;
let pingTimer: number | undefined;
let actionTimer: number | undefined;

let fitFrame = 0;
let lastClockText = "";
let lastClockDigits = 0;
let lastPhaseText = "";
let lastToggleLabel = "";
let lastDurationLabel = "";
let lastRuleText = "";
let lastNextAlertLabel = "";
let lastMeterPercent = -1;
let lastNextAlertText = "";
let lastAlertKind: AlertKind | null = null;
let previousMilestone: number | null = null;
let lastRenderedConnection: Connection | null = null;
let lastRenderedRunning: boolean | null = null;
let lastRenderedReady: boolean | null = null;
let lastRenderedPending: boolean | null = null;
let lastDurationButtonDisabled: boolean | null = null;

function readSoundPreference(): boolean {
  try {
    return localStorage.getItem(SOUND_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

function writeSoundPreference(enabled: boolean): void {
  try {
    localStorage.setItem(SOUND_STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    // Storage can be unavailable in private browsing.
  }
}

let soundEnabled = readSoundPreference();
let audioContext: AudioContext | null = null;

type AudioContextConstructor = typeof AudioContext;

function getAudioContextConstructor(): AudioContextConstructor | null {
  const candidate =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextConstructor })
      .webkitAudioContext;
  return candidate ?? null;
}

function ensureAudioContext(): AudioContext | null {
  if (!soundEnabled) return null;
  if (!audioContext) {
    const Constructor = getAudioContextConstructor();
    if (!Constructor) return null;
    try {
      audioContext = new Constructor();
    } catch {
      return null;
    }
  }
  if (audioContext.state === "suspended") {
    void audioContext.resume().catch(() => {});
  }
  return audioContext;
}

function unlockAudio(): void {
  ensureAudioContext();
}

function playChime(kind: Exclude<AlertKind, "none">): void {
  if (!soundEnabled) return;
  const context = ensureAudioContext();
  if (!context) return;

  const notes =
    kind === "timeup"
      ? [880, 1108.73, 1318.51, 880, 1318.51]
      : [880, 1108.73, 1318.51];
  const spacing = kind === "timeup" ? 0.16 : 0.17;

  const schedule = () => {
    const start = context.currentTime + 0.04;
    notes.forEach((frequency, index) => {
      const noteStart = start + index * spacing;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(frequency, noteStart);
      gain.gain.setValueAtTime(0.0001, noteStart);
      gain.gain.exponentialRampToValueAtTime(0.16, noteStart + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, noteStart + 0.5);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(noteStart);
      oscillator.stop(noteStart + 0.52);
    });
  };

  if (context.state === "running") {
    schedule();
  } else {
    void context
      .resume()
      .then(schedule)
      .catch(() => {});
  }
}

function playConfirmationTone(): void {
  if (!soundEnabled) return;
  const context = ensureAudioContext();
  if (!context) return;
  const play = () => {
    const start = context.currentTime + 0.02;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(880, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.1, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(start);
    oscillator.stop(start + 0.24);
  };
  if (context.state === "running") play();
  else void context.resume().then(play).catch(() => {});
}

function renderSoundButton(): void {
  soundButton.setAttribute("aria-pressed", String(soundEnabled));
  soundButton.setAttribute("aria-label", "通知音");
  soundButton.title = soundEnabled ? "通知音：オン（M）" : "通知音：オフ（M）";
  soundOnIcon?.toggleAttribute("hidden", !soundEnabled);
  soundOffIcon?.toggleAttribute("hidden", soundEnabled);
}

soundButton.addEventListener("click", () => {
  soundEnabled = !soundEnabled;
  writeSoundPreference(soundEnabled);
  renderSoundButton();
  if (soundEnabled) playConfirmationTone();
});

const fullscreenSupported =
  typeof document.documentElement.requestFullscreen === "function" &&
  document.fullscreenEnabled;

function renderFullscreenButton(): void {
  const active = Boolean(document.fullscreenElement);
  fullscreenButton.setAttribute(
    "aria-label",
    active ? "全画面表示を終了" : "全画面表示",
  );
  fullscreenButton.title = active
    ? "全画面表示を終了（F）"
    : "全画面表示（F）";
  fullscreenEnterIcon?.toggleAttribute("hidden", active);
  fullscreenExitIcon?.toggleAttribute("hidden", !active);
}

if (!fullscreenSupported) {
  fullscreenButton.hidden = true;
}

fullscreenButton.addEventListener("click", () => {
  if (!fullscreenSupported) return;
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
  } else {
    void document.documentElement.requestFullscreen().catch(() => {});
  }
});
document.addEventListener("fullscreenchange", renderFullscreenButton);

function fitClock(): void {
  fitFrame = 0;
  if (clock.clientWidth === 0 || clock.clientHeight === 0) return;
  clockText.style.fontSize = "100px";
  const textRect = clockText.getBoundingClientRect();
  if (textRect.width === 0 || textRect.height === 0) return;
  const scale = Math.min(
    clock.clientWidth / textRect.width,
    clock.clientHeight / textRect.height,
  );
  clockText.style.fontSize = `${Math.max(20, Math.floor(scale * 100))}px`;
}

function scheduleFitClock(): void {
  if (fitFrame !== 0) return;
  fitFrame = window.requestAnimationFrame(fitClock);
}

function buildPresetButtons(): void {
  for (const minutes of DURATION_PRESETS_MINUTES) {
    const durationMs = minutes * 60_000;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "preset-button";
    button.dataset.durationMs = String(durationMs);
    button.textContent = `${minutes}分`;
    button.addEventListener("click", () => {
      if (pending) return;
      closeDurationDialog();
      sendRequest({ action: "setDuration", durationMs });
    });
    presetGrid.appendChild(button);
  }
}

function renderPresetSelection(): void {
  for (const button of presetGrid.querySelectorAll<HTMLButtonElement>(
    ".preset-button",
  )) {
    const selected =
      snapshot !== null &&
      Number(button.dataset.durationMs) === snapshot.durationMs;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  }
}

function updateControls(): void {
  const ready = snapshot !== null;
  if (lastRenderedReady !== ready) {
    lastRenderedReady = ready;
    app.dataset.ready = String(ready);
  }
  if (lastRenderedPending !== pending) {
    lastRenderedPending = pending;
    app.dataset.pending = String(pending);
    toggleButton.setAttribute("aria-busy", String(pending));
  }

  const canReachServer = ready && connection === "online";
  toggleButton.disabled = !canReachServer;
  resetButton.disabled =
    !canReachServer ||
    pending ||
    (snapshot !== null && !snapshot.running && snapshot.accumulatedMs === 0);

  const durationLocked =
    snapshot !== null &&
    (snapshot.running ||
      (snapshot.accumulatedMs > 0 && !isFinished(snapshot)));
  const durationDisabled = !canReachServer || pending || durationLocked;
  if (lastDurationButtonDisabled !== durationDisabled) {
    lastDurationButtonDisabled = durationDisabled;
    durationButton.disabled = durationDisabled;
  }
  const durationTitle =
    durationLocked && canReachServer && !pending
      ? "リセットすると時間を変更できます"
      : "設定時間（T）";
  if (durationButton.title !== durationTitle) {
    durationButton.title = durationTitle;
  }
}

function renderConnection(): void {
  if (lastRenderedConnection !== connection) {
    lastRenderedConnection = connection;
    app.dataset.connection = connection;
  }

  const label =
    connection === "online"
      ? "同期中"
      : connection === "connecting"
        ? "接続中…"
        : "再接続中…";
  if (statusLabel.textContent !== label) statusLabel.textContent = label;

  if (connection === "online") {
    statusViewers.hidden = false;
    const text = `${viewers}台`;
    if (statusViewers.textContent !== text) statusViewers.textContent = text;
  } else {
    statusViewers.hidden = true;
  }

  updateControls();
}

function getToggleLabel(): string {
  if (!snapshot) return "スタート";
  if (snapshot.running) return "一時停止";
  if (isFinished(snapshot)) return "もう一度";
  return snapshot.accumulatedMs > 0 ? "再開" : "スタート";
}

function renderState(): void {
  const running = snapshot?.running ?? false;
  if (lastRenderedRunning !== running) {
    lastRenderedRunning = running;
    app.dataset.running = String(running);
    iconPlay.toggleAttribute("hidden", running);
    iconPause.toggleAttribute("hidden", !running);
  }

  const label = getToggleLabel();
  if (lastToggleLabel !== label) {
    lastToggleLabel = label;
    toggleLabel.textContent = label;
    toggleButton.setAttribute("aria-label", label);
  }

  const durationText = snapshot ? formatClock(snapshot.durationMs) : "05:00";
  if (lastDurationLabel !== durationText) {
    lastDurationLabel = durationText;
    durationLabel.textContent = durationText;
    durationButton.setAttribute(
      "aria-label",
      `カウントダウンの時間を設定（現在 ${durationText}）`,
    );
  }

  updateControls();
  void syncWakeLock();
}

function setAlertKind(kind: AlertKind): void {
  if (lastAlertKind === kind) return;
  lastAlertKind = kind;
  const active = kind !== "none";
  app.dataset.alert = String(active);
  app.dataset.alertKind = kind;
  phaseLabel.hidden = active;
  alertBadge.hidden = !active;
  if (active) {
    alertBadge.textContent = kind === "timeup" ? "時間です" : "5分経過";
  }
}

function tick(): void {
  if (!snapshot) return;

  const now = Date.now() + offsetMs;
  const info = getCountdownInfo(snapshot, now);
  const running = snapshot.running;
  const finished = isFinished(snapshot);

  const clockValue = formatClock(info.remainingMs);
  if (lastClockText !== clockValue) {
    lastClockText = clockValue;
    clockText.textContent = clockValue;
    const totalSeconds = Math.floor(info.remainingMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    clock.setAttribute("aria-label", `残り時間 ${minutes}分${seconds}秒`);
    if (lastClockDigits !== clockValue.length) {
      lastClockDigits = clockValue.length;
      scheduleFitClock();
    }
  }

  const previousKind = lastAlertKind;
  setAlertKind(info.kind);

  const phaseText =
    info.kind === "timeup"
      ? "時間です"
      : info.kind === "periodic"
        ? "5分経過"
        : running
          ? "カウントダウン中"
          : snapshot.accumulatedMs > 0 && !finished
            ? "一時停止中"
            : "待機中";
  if (lastPhaseText !== phaseText) {
    lastPhaseText = phaseText;
    phaseLabel.textContent = phaseText;
  }

  const percent = Math.min(100, Math.max(0, info.meterProgress * 100));
  if (lastMeterPercent !== percent) {
    lastMeterPercent = percent;
    meterFill.style.width = `${percent}%`;
    meter.setAttribute("aria-valuenow", String(Math.round(percent)));
  }

  const ruleText =
    info.kind === "timeup"
      ? "時間になりました。もう一度押すと再スタート"
      : info.kind === "periodic"
        ? "5分経過。そのまま続けられます"
        : "5分ごとに赤く光って知らせます";
  if (lastRuleText !== ruleText) {
    lastRuleText = ruleText;
    ruleLabel.textContent = ruleText;
  }

  const nextLabel = info.kind === "timeup" ? "終了" : "次の赤まで";
  if (lastNextAlertLabel !== nextLabel) {
    lastNextAlertLabel = nextLabel;
    nextAlertLabel.textContent = nextLabel;
  }

  const nextText = formatClock(Math.ceil(info.nextAlertInMs / 1000) * 1000);
  if (lastNextAlertText !== nextText) {
    lastNextAlertText = nextText;
    nextAlertTime.textContent = nextText;
  }

  if (previousKind !== null) {
    if (info.kind === "timeup" && previousKind !== "timeup") {
      playChime("timeup");
    } else if (
      info.kind === "periodic" &&
      previousMilestone !== null &&
      info.milestone > previousMilestone
    ) {
      playChime("periodic");
    }
  }
  previousMilestone = info.milestone;
}

function clearActionTimer(): void {
  if (actionTimer !== undefined) {
    window.clearTimeout(actionTimer);
    actionTimer = undefined;
  }
}

function applySnapshot(message: SnapshotMessage): void {
  offsetMs = message.serverNow - Date.now();
  viewers = message.viewers;
  snapshot = message.state;

  pending = false;
  clearActionTimer();

  if (connection !== "online") {
    connection = "online";
    reconnectAttempt = 0;
  }
  renderConnection();
  renderState();
  tick();
}

function handleServerMessage(raw: unknown): void {
  if (typeof raw !== "string") return;

  let message: ServerMessage;
  try {
    message = JSON.parse(raw) as ServerMessage;
  } catch {
    return;
  }
  if (typeof message !== "object" || message === null) return;

  if (message.type === "snapshot") {
    applySnapshot(message);
    return;
  }

  if (message.type === "pong" && typeof message.t === "number") {
    const receivedAt = Date.now();
    const roundTrip = receivedAt - message.t;
    if (roundTrip >= 0 && roundTrip < 10_000) {
      offsetMs = message.serverNow - (message.t + roundTrip / 2);
    }
  }
}

function stopPing(): void {
  if (pingTimer !== undefined) {
    window.clearInterval(pingTimer);
    pingTimer = undefined;
  }
}

function sendPing(): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const message: ClientMessage = { type: "ping", t: Date.now() };
  try {
    socket.send(JSON.stringify(message));
  } catch {
    // The close handler will schedule a reconnect.
  }
}

function startPing(): void {
  stopPing();
  pingTimer = window.setInterval(sendPing, PING_INTERVAL_MS);
}

function scheduleReconnect(): void {
  if (reconnectTimer !== undefined) return;
  const base = Math.min(5_000, 800 * 2 ** Math.min(reconnectAttempt, 3));
  reconnectAttempt += 1;
  reconnectTimer = window.setTimeout(
    () => {
      reconnectTimer = undefined;
      connect();
    },
    base + Math.random() * 300,
  );
}

function handleSocketClosed(): void {
  socket = null;
  stopPing();
  clearActionTimer();
  pending = false;
  connection = "offline";
  renderConnection();
  renderState();
  scheduleReconnect();
}

function connect(): void {
  if (
    socket &&
    (socket.readyState === WebSocket.CONNECTING ||
      socket.readyState === WebSocket.OPEN)
  ) {
    return;
  }
  if (reconnectTimer !== undefined) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  let nextSocket: WebSocket;
  try {
    nextSocket = new WebSocket(`${protocol}//${window.location.host}/api/ws`);
  } catch {
    connection = "offline";
    renderConnection();
    scheduleReconnect();
    return;
  }
  socket = nextSocket;

  nextSocket.addEventListener("open", () => {
    if (socket !== nextSocket) return;
    startPing();
  });

  nextSocket.addEventListener("message", (event) => {
    if (socket !== nextSocket) return;
    handleServerMessage(event.data);
  });

  nextSocket.addEventListener("close", () => {
    if (socket !== nextSocket) return;
    handleSocketClosed();
  });

  nextSocket.addEventListener("error", () => {
    // A close event follows, which handles the reconnect.
  });
}

function sendRequest(request: TimerRequest): void {
  if (!snapshot || connection !== "online" || pending) return;
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    const staleSocket = socket;
    connection = "offline";
    renderConnection();
    renderState();
    try {
      staleSocket?.close();
    } catch {
      // Ignore a socket that is already closed.
    }
    scheduleReconnect();
    return;
  }

  pending = true;
  updateControls();

  const message: ClientMessage =
    request.action === "setDuration"
      ? {
          type: "action",
          action: "setDuration",
          durationMs: request.durationMs,
        }
      : { type: "action", action: request.action };
  try {
    socket.send(JSON.stringify(message));
  } catch {
    pending = false;
    updateControls();
    try {
      socket.close();
    } catch {
      // Ignore a socket that is already closed.
    }
    return;
  }

  clearActionTimer();
  const sentOn = socket;
  actionTimer = window.setTimeout(() => {
    actionTimer = undefined;
    if (!pending) return;
    pending = false;
    updateControls();
    try {
      sentOn.close();
    } catch {
      // Ignore a socket that is already closed.
    }
  }, ACTION_TIMEOUT_MS);
}

function openResetDialog(): void {
  if (resetButton.disabled) return;
  resetDialog.returnValue = "cancel";
  if (typeof resetDialog.showModal === "function") {
    resetDialog.showModal();
  } else {
    resetDialog.setAttribute("open", "");
  }
}

function closeDurationDialog(): void {
  if (durationDialog.open) {
    durationDialog.close("cancel");
  } else {
    durationDialog.removeAttribute("open");
  }
}

function openDurationDialog(): void {
  if (durationButton.disabled) return;
  renderPresetSelection();
  if (typeof durationDialog.showModal === "function") {
    durationDialog.showModal();
  } else {
    durationDialog.setAttribute("open", "");
  }
}

toggleButton.addEventListener("click", () => {
  sendRequest({ action: "toggle" });
});

resetButton.addEventListener("click", openResetDialog);
durationButton.addEventListener("click", openDurationDialog);
durationCancel.addEventListener("click", closeDurationDialog);

durationDialog.addEventListener("click", (event) => {
  if (event.target === durationDialog) closeDurationDialog();
});

resetDialog.addEventListener("close", () => {
  if (resetDialog.returnValue === "confirm") sendRequest({ action: "reset" });
});

resetDialog.addEventListener("click", (event) => {
  if (event.target === resetDialog) resetDialog.close("cancel");
});

window.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
    return;
  }
  if (resetDialog.open || durationDialog.open) return;
  if (event.repeat) return;

  const target = event.target;
  const onInteractive =
    target instanceof Element &&
    target.closest(
      "button, a, input, textarea, select, summary, [contenteditable='true']",
    ) !== null;

  if (event.code === "Space") {
    if (onInteractive) return;
    event.preventDefault();
    if (!toggleButton.disabled && !pending) {
      sendRequest({ action: "toggle" });
    }
    return;
  }

  const key = event.key.toLowerCase();
  if (key === "r") {
    event.preventDefault();
    openResetDialog();
  } else if (key === "t") {
    event.preventDefault();
    openDurationDialog();
  } else if (key === "f") {
    event.preventDefault();
    fullscreenButton.click();
  } else if (key === "m") {
    event.preventDefault();
    soundButton.click();
  }
});

window.addEventListener("pointerdown", unlockAudio, {
  capture: true,
  passive: true,
});
window.addEventListener("keydown", unlockAudio, { capture: true });

let wakeLock: WakeLockSentinel | null = null;
let wakeLockPending = false;

async function syncWakeLock(): Promise<void> {
  const want =
    Boolean(snapshot?.running) && document.visibilityState === "visible";

  if (!want) {
    if (wakeLock) {
      const current = wakeLock;
      wakeLock = null;
      try {
        await current.release();
      } catch {
        // The browser may have released it already.
      }
    }
    return;
  }

  if (wakeLock || wakeLockPending || !("wakeLock" in navigator)) return;

  wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    });
    if (Boolean(snapshot?.running) && document.visibilityState === "visible") {
      wakeLock = lock;
    } else {
      await lock.release();
    }
  } catch {
    // Wake Lock is optional; the timer keeps running without it.
  } finally {
    wakeLockPending = false;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (!socket || socket.readyState > WebSocket.OPEN) {
      reconnectAttempt = 0;
      connect();
    } else if (socket.readyState === WebSocket.OPEN) {
      sendPing();
    }
    tick();
  }
  void syncWakeLock();
});

window.addEventListener("online", () => {
  reconnectAttempt = 0;
  if (reconnectTimer !== undefined) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  if (!socket || socket.readyState > WebSocket.OPEN) connect();
});

buildPresetButtons();

new ResizeObserver(scheduleFitClock).observe(clock);
document.fonts?.ready.then(scheduleFitClock).catch(() => {});
document.fonts?.addEventListener("loadingdone", scheduleFitClock);

renderSoundButton();
renderFullscreenButton();
renderConnection();
renderState();
updateControls();
scheduleFitClock();

window.setInterval(tick, 100);
connect();
