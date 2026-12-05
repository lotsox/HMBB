<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import mpegts from "mpegts.js";
import { ApiError, describeError, getLiveStream, IS_MOCK, sendCommand } from "../api";
import Icon from "../components/Icon.vue";
import type { IconName } from "../icons";
import SegmentedControl from "../components/SegmentedControl.vue";
import Switch from "../components/Switch.vue";
import VolumeControl from "../components/VolumeControl.vue";
import { useToasts } from "../composables/useToast";
import { navigate, routes } from "../router";
import { devicesState, findDevice, loadDevices } from "../store";
import {
  PROTOCOL_LABEL,
  QUALITY_OPTIONS,
  qualityOptionsForDevice,
  type CameraCommand,
  type CryLevel,
  type FlipAxis,
  type LiveQuality,
  type PtzDirection,
  type SegmentOption,
  type TrackMode,
} from "../types";

const props = defineProps<{ deviceId: string }>();
const toast = useToasts();

/* ------------------------------------------------------------------ */
/* Device meta                                                          */
/* ------------------------------------------------------------------ */

const device = computed(() => findDevice(props.deviceId));
const deviceName = computed(() => device.value?.deviceName || "摄像头");
const isOnline = computed(() => device.value?.online ?? true);
const protocolLabel = computed(() => (device.value ? PROTOCOL_LABEL[device.value.protocol] : ""));
/** Older gateways omit `canControl`; only an explicit `false` blocks the control panel. */
const canControl = computed(() => device.value?.canControl !== false);
const READONLY_MESSAGE = "当前为只读共享设备，无法远程控制";

/* ------------------------------------------------------------------ */
/* Player                                                               */
/* ------------------------------------------------------------------ */

type View = "connecting" | "playing" | "paused" | "disconnected" | "error" | "unsupported";

const RELAY_UNAVAILABLE_MESSAGE =
  "本地视频中继未启动或不可达（默认 127.0.0.1:19001），请先启动本地 XP2P 中继（./relay-xp2p/start-relay.sh）后再试";

const quality = ref<LiveQuality>("high");
const qualityOptions = computed(() => qualityOptionsForDevice(device.value?.deviceType ?? ""));
const qualityLabel = computed(
  () =>
    qualityOptions.value.find(o => o.value === quality.value)?.label ??
    QUALITY_OPTIONS.find(o => o.value === quality.value)?.label ??
    quality.value,
);

const view = ref<View>("connecting");
const errorMessage = ref("");
const disconnectTitle = ref("视频流已断开");
const disconnectMessage = ref("请检查网络或设备状态后重新连接");
const buffering = ref(false);
const resolution = ref("");
const muted = ref(true);
const VOLUME_STORAGE_KEY = "hmbb:volume";
function loadSavedVolume(): number {
  try {
    const raw = window.localStorage.getItem(VOLUME_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return Math.min(100, Math.max(0, Math.round(parsed)));
    }
  } catch {
    // ignore storage errors
  }
  return 80;
}
const volume = ref<number>(loadSavedVolume());
const videoEl = ref<HTMLVideoElement | null>(null);
const stageFrameEl = ref<HTMLElement | null>(null);

let player: mpegts.Player | null = null;
let connectSeq = 0;
let clockTimer: number | undefined;

const clock = ref(formatClock(new Date()));
function formatClock(d: Date): string {
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

function teardownPlayer(): void {
  const p = player;
  player = null;
  if (p) {
    try {
      p.pause();
      p.unload();
      p.detachMediaElement();
      p.destroy();
    } catch {
      // player may already be destroyed
    }
  }

  const video = videoEl.value;
  if (video) {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // ignore media element reset failures
    }
  }
  resolution.value = "";
  buffering.value = false;
}

function describeLiveError(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.reason) {
      case "offline":
        return "设备当前离线，请确认摄像头已通电并连接到网络";
      case "missing_fields":
        return "设备缺少直播所需的配置，请先在手机 App 中完成设备初始化";
      case "not_found":
        return "未找到该设备，请返回设备列表重试";
      case "network_error":
        return err.message;
      default:
        return err.message || "无法获取直播流，请稍后重试";
    }
  }
  return describeError(err);
}

function isAutoplayBlocked(err: unknown): boolean {
  return err instanceof Error && (err.name === "NotAllowedError" || err.name === "SecurityError");
}

interface PlayerErrorInfo {
  code?: number;
  statusCode?: number;
  msg?: string;
}

/**
 * mpegts.js surfaces loader failures as `(errorType, detail, info)`. A 502 from the gateway
 * `/live/` route means the local XP2P relay is down, not a generic transient stream drop.
 */
function isRelayUnavailable(errType: string, info?: PlayerErrorInfo): boolean {
  const status = Number(info?.statusCode ?? info?.code);
  if (status === 502) return true;
  if (errType !== mpegts.ErrorTypes.NETWORK_ERROR) return false;
  return status === -1 || status === 19 || status === 0 || /network error/i.test(info?.msg ?? "");
}

function isCodecUnsupported(errType: string, errDetail: string): boolean {
  if (errType !== mpegts.ErrorTypes.MEDIA_ERROR) return false;
  return (
    errDetail === mpegts.ErrorDetails.MEDIA_CODEC_UNSUPPORTED ||
    errDetail === mpegts.ErrorDetails.MEDIA_MSE_ERROR
  );
}

function attachPlayer(url: string, seq: number): void {
  const video = videoEl.value;
  if (!video) {
    view.value = "error";
    errorMessage.value = "播放器初始化失败，请刷新页面重试";
    return;
  }

  const p = mpegts.createPlayer(
    { type: "flv", url, isLive: true },
    {
      enableWorker: false,
      enableStashBuffer: false,
      liveBufferLatencyChasing: true,
      liveBufferLatencyMaxLatency: 2.0,
      liveBufferLatencyMinRemain: 0.5,
      autoCleanupSourceBuffer: true,
    },
  );
  player = p;

  let failed = false;
  const fail = (kind: "disconnected" | "relay" | "codec" = "disconnected"): void => {
    if (failed || seq !== connectSeq) return;
    failed = true;
    // Defer destroy out of mpegts.js's synchronous event dispatch to avoid null-emitter exceptions.
    window.setTimeout(() => {
      if (player === p) teardownPlayer();
    }, 0);
    if (kind === "relay") {
      disconnectTitle.value = "本地视频中继不可达";
      disconnectMessage.value = RELAY_UNAVAILABLE_MESSAGE;
    } else if (kind === "codec") {
      disconnectTitle.value = "浏览器不支持 H.265/HEVC 视频解码";
      disconnectMessage.value =
        "摄像头输出 H.265/HEVC 视频流，当前浏览器未启用 HEVC 硬解（请开启浏览器硬件加速或使用支持 HEVC 的 Chrome / Edge）";
    } else {
      disconnectTitle.value = "视频流已断开";
      disconnectMessage.value = "请检查网络或设备状态后重新连接";
    }
    view.value = "disconnected";
  };

  p.on(mpegts.Events.ERROR, (errType: string, errDetail: string, info?: PlayerErrorInfo) => {
    console.warn("[mpegts] 播放错误:", errType, errDetail, info);
    if (isRelayUnavailable(errType, info)) {
      fail("relay");
    } else if (isCodecUnsupported(errType, errDetail)) {
      fail("codec");
    } else {
      fail("disconnected");
    }
  });
  p.on(mpegts.Events.LOADING_COMPLETE, () => {
    console.info("[mpegts] 直播流已结束");
    fail("disconnected");
  });
  p.on(mpegts.Events.MEDIA_INFO, (info: { width?: number; height?: number } | null) => {
    if (info?.width && info?.height) resolution.value = `${info.width}×${info.height}`;
  });

  video.muted = muted.value;
  video.volume = volume.value / 100;
  p.attachMediaElement(video);
  p.load();
  // mpegts.js types `play()` as `void | Promise<void>`; normalize so rejections are always handled.
  Promise.resolve(p.play()).catch((err: unknown) => {
    if (seq !== connectSeq) return;
    if (isAutoplayBlocked(err)) view.value = "paused";
  });
}

/** Fetch a fresh stream URL and (re)start the player. Never auto-retries on failure. */
async function connect(): Promise<void> {
  const seq = ++connectSeq;
  teardownPlayer();
  view.value = "connecting";
  errorMessage.value = "";
  disconnectTitle.value = "视频流已断开";
  disconnectMessage.value = "请检查网络或设备状态后重新连接";

  try {
    const res = await getLiveStream(props.deviceId, quality.value);
    if (seq !== connectSeq) return;

    if (res.mode === "tutk") {
      view.value = "unsupported";
      return;
    }

    if (IS_MOCK) {
      view.value = "playing";
      return;
    }

    if (!mpegts.isSupported()) {
      view.value = "error";
      errorMessage.value = "当前浏览器不支持 FLV 直播，请使用 Chrome / Edge 等现代浏览器";
      return;
    }

    attachPlayer(res.streamUrl, seq);
  } catch (err) {
    if (seq !== connectSeq) return;
    view.value = "error";
    errorMessage.value = describeLiveError(err);
  }
}

/** Quality/reconnect actions also wait for cold-session metadata before requesting a grant. */
async function connectWhenReady(): Promise<void> {
  if (devicesState.value !== "ready") {
    try {
      await loadDevices();
    } catch {
      // `connect()` will surface the gateway error.
    }
  }
  await connect();
}

function reconnect(): void {
  void connectWhenReady();
}

function resumePlayback(): void {
  const video = videoEl.value;
  if (!video) return;
  video
    .play()
    .then(() => {
      view.value = "playing";
    })
    .catch(() => undefined);
}

function onVideoPlaying(): void {
  if (view.value === "connecting" || view.value === "paused") view.value = "playing";
  buffering.value = false;
}

function onVideoWaiting(): void {
  if (view.value === "playing") buffering.value = true;
}

function onVideoError(): void {
  if (!player) return;
  console.warn("[video] media element error");
  teardownPlayer();
  view.value = "disconnected";
}

watch(muted, value => {
  const video = videoEl.value;
  if (video) video.muted = value;
});

watch(volume, value => {
  const clamped = Math.min(100, Math.max(0, Math.round(value)));
  const video = videoEl.value;
  if (video) video.volume = clamped / 100;
  try {
    window.localStorage.setItem(VOLUME_STORAGE_KEY, String(clamped));
  } catch {
    // ignore storage errors
  }
});

/* ------------------------------------------------------------------ */
/* Fullscreen                                                            */
/* ------------------------------------------------------------------ */

/**
 * Which fullscreen implementation currently owns the picture:
 *   standard        – W3C Fullscreen API on `.stage__frame`
 *   webkit-container – legacy `webkitRequestFullscreen` on `.stage__frame` (older Safari)
 *   webkit-video    – Safari's native `<video>` fullscreen (browser-owned controls)
 */
type FullscreenMode = "none" | "standard" | "webkit-container" | "webkit-video";

/** Vendor-prefixed document API present in Safari ≤ 15.x (no `any`, keeps `vue-tsc` strict). */
interface WebkitDocument {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

interface WebkitHTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

interface WebkitHTMLVideoElement {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
}

const fullscreenMode = ref<FullscreenMode>("none");
const isFullscreen = computed(() => fullscreenMode.value !== "none");

/** Derive the mode from the browser, never from our own bookkeeping, so Esc / native exits stay in sync. */
function syncFullscreenState(): void {
  const stage = stageFrameEl.value;
  if (stage && document.fullscreenElement === stage) {
    fullscreenMode.value = "standard";
    return;
  }
  if (stage && (document as WebkitDocument).webkitFullscreenElement === stage) {
    fullscreenMode.value = "webkit-container";
    return;
  }
  if ((videoEl.value as WebkitHTMLVideoElement | null)?.webkitDisplayingFullscreen) {
    fullscreenMode.value = "webkit-video";
    return;
  }
  fullscreenMode.value = "none";
}

const FULLSCREEN_UNSUPPORTED_MESSAGE = "当前浏览器不支持全屏播放";
const FULLSCREEN_ENTER_FAILED_MESSAGE = "无法进入全屏播放";

/**
 * Toggle fullscreen. Entering must run synchronously inside the user gesture
 * (click / dblclick) — no `await` before the request is issued.
 */
async function toggleFullscreen(): Promise<void> {
  const stage = stageFrameEl.value;
  const video = videoEl.value as WebkitHTMLVideoElement | null;
  const webkitDoc = document as WebkitDocument;

  if (isFullscreen.value) {
    try {
      if (fullscreenMode.value === "standard" && document.exitFullscreen) {
        await document.exitFullscreen();
      } else if (fullscreenMode.value === "webkit-container" && webkitDoc.webkitExitFullscreen) {
        await webkitDoc.webkitExitFullscreen();
      } else if (fullscreenMode.value === "webkit-video" && video?.webkitExitFullscreen) {
        video.webkitExitFullscreen();
      }
    } catch {
      // Exit is rejected when the browser already left fullscreen (Esc); state is resynced below.
    }
    syncFullscreenState();
    return;
  }

  try {
    if (stage?.requestFullscreen) {
      await stage.requestFullscreen();
      syncFullscreenState();
      return;
    }
    const webkitRequest = (stage as WebkitHTMLElement | null)?.webkitRequestFullscreen;
    if (stage && webkitRequest) {
      await webkitRequest.call(stage);
      syncFullscreenState();
      return;
    }
    if (video?.webkitEnterFullscreen) {
      // Safari native video fullscreen: the browser renders its own controls and fires
      // `webkitbeginfullscreen` / `webkitendfullscreen` (both wired in the template), so the
      // mode is set by those events rather than here.
      video.webkitEnterFullscreen();
      return;
    }
    toast.warning(FULLSCREEN_UNSUPPORTED_MESSAGE);
  } catch {
    syncFullscreenState();
    toast.warning(FULLSCREEN_ENTER_FAILED_MESSAGE);
  }
}

let suppressQualityConnect = false;
let prepareSeq = 0;

/** Keep the selected quality valid for the current model (e.g. baby2 has no 4K option). */
async function applyDeviceQuality(): Promise<void> {
  if (qualityOptions.value.some(option => option.value === quality.value)) return;
  suppressQualityConnect = true;
  quality.value = "high";
  await nextTick();
  suppressQualityConnect = false;
}

/**
 * Cold-session guard: load the device list before requesting a live grant so `deviceType`,
 * `canControl`, `protocol` and `onlineStatus` are all available to the player and controls.
 */
async function prepareAndConnect(): Promise<void> {
  const prep = ++prepareSeq;
  connectSeq++;
  teardownPlayer();
  view.value = "connecting";
  errorMessage.value = "";
  resetControls();

  if (devicesState.value !== "ready") {
    try {
      await loadDevices();
    } catch {
      // `connect()` will surface the corresponding gateway error in the stage overlay.
    }
  }
  if (prep !== prepareSeq) return;

  await applyDeviceQuality();
  if (prep !== prepareSeq) return;

  await connect();
}

watch(quality, () => {
  if (suppressQualityConnect) return;
  void connectWhenReady();
});

watch(
  () => props.deviceId,
  () => {
    void prepareAndConnect();
  },
);

onMounted(() => {
  clockTimer = window.setInterval(() => {
    clock.value = formatClock(new Date());
  }, 1000);
  // Esc / F11 / native browser exit all funnel through these events — no keydown handling needed.
  document.addEventListener("fullscreenchange", syncFullscreenState);
  document.addEventListener("webkitfullscreenchange", syncFullscreenState);
  void prepareAndConnect();
});

onBeforeUnmount(() => {
  prepareSeq++;
  connectSeq++;
  window.clearInterval(clockTimer);
  document.removeEventListener("fullscreenchange", syncFullscreenState);
  document.removeEventListener("webkitfullscreenchange", syncFullscreenState);
  teardownPlayer();
});

/* ------------------------------------------------------------------ */
/* Camera control panel                                                 */
/* ------------------------------------------------------------------ */

const controls = reactive({
  forceIr: false,
  trackMode: 0 as TrackMode,
  cryLevel: 1 as CryLevel,
  sleepTracking: false,
  flipH: false,
  flipV: false,
  led: true,
  watermark: true,
});

const busy = reactive<Record<string, boolean>>({});
const activeDir = ref<PtzDirection | null>(null);

/**
 * Bumped by `resetControls()` on every device switch / reconnect. `runControl` snapshots it so a
 * command that settles late for a previously opened device can neither revert the optimistic
 * values nor clear `busy[key]` that now belongs to the newly opened device's in-flight command.
 */
let controlEpoch = 0;

const PTZ_LABEL: Record<PtzDirection, string> = { UP: "向上", DOWN: "向下", LEFT: "向左", RIGHT: "向右" };
const PTZ_ICON: Record<PtzDirection, IconName> = {
  UP: "chevron-up",
  DOWN: "chevron-down",
  LEFT: "chevron-left",
  RIGHT: "chevron-right",
};

const TRACK_OPTIONS: ReadonlyArray<SegmentOption<TrackMode>> = [
  { value: 0, label: "关闭" },
  { value: 1, label: "人物" },
  { value: 2, label: "宝宝" },
];
const CRY_OPTIONS: ReadonlyArray<SegmentOption<CryLevel>> = [
  { value: 0, label: "低" },
  { value: 1, label: "中" },
  { value: 2, label: "高" },
];

/** Drop every optimistic control value so another camera's state never leaks across devices. */
function resetControls(): void {
  controlEpoch++;
  controls.forceIr = false;
  controls.trackMode = 0;
  controls.cryLevel = 1;
  controls.sleepTracking = false;
  controls.flipH = false;
  controls.flipV = false;
  controls.led = true;
  controls.watermark = true;
  activeDir.value = null;
  for (const key of Object.keys(busy)) delete busy[key];
}

function ensureControllable(): boolean {
  if (canControl.value) return true;
  toast.warning(READONLY_MESSAGE);
  return false;
}

function reportResult(res: { relayed: boolean; confirmed?: boolean; message?: string }, successText: string): void {
  if (res.confirmed === true) {
    toast.success(successText);
    return;
  }
  if (res.confirmed === false || res.relayed) {
    toast.info("指令已转发至本地中继（待设备确认）");
    return;
  }
  toast.warning(res.message || "指令已接收，但设备尚未确认执行");
}

/**
 * Optimistically apply a control, revert + toast on gateway failure.
 * `busy[key]` disables the control while the command is in flight.
 * Every post-await write is gated on `controlEpoch` so a response that lands after a device
 * switch is ignored instead of rolling back the new device's controls.
 */
async function runControl(
  key: string,
  command: CameraCommand,
  apply: () => void,
  revert: () => void,
  successText: string,
): Promise<void> {
  if (!ensureControllable()) return;
  if (busy[key]) return;
  const epoch = controlEpoch;
  busy[key] = true;
  apply();
  try {
    const res = await sendCommand(props.deviceId, command);
    if (epoch !== controlEpoch) return;
    reportResult(res, successText);
  } catch (err) {
    if (epoch !== controlEpoch) return;
    revert();
    toast.error(describeError(err));
  } finally {
    if (epoch === controlEpoch) busy[key] = false;
  }
}

/**
 * FORCE_RGB protocol mapping (must stay identical to `gateway/src/commands.ts`):
 *   forceIr === false -> `FORCE_RGB,0` (强制彩色开启)
 *   forceIr === true  -> `FORCE_RGB,1` (关闭强制彩色, 设备自动切换)
 * The Switch shows the user-facing "强制彩色" state while `forceIr` keeps its exact API value.
 */
const forceColor = computed<boolean>({
  get: () => !controls.forceIr,
  set: enabled => setForceColor(enabled),
});

function setForceColor(enabled: boolean): void {
  setForceIr(!enabled);
}

function setForceIr(ir: boolean): void {
  const prev = controls.forceIr;
  void runControl(
    "night",
    { type: "night_vision", forceIr: ir },
    () => {
      controls.forceIr = ir;
    },
    () => {
      controls.forceIr = prev;
    },
    ir ? "强制彩色已关闭（自动切换）" : "强制彩色已开启",
  );
}

const trackMode = computed<TrackMode>({
  get: () => controls.trackMode,
  set: value => setTrackMode(value),
});

function setTrackMode(mode: TrackMode): void {
  const prev = controls.trackMode;
  const label = TRACK_OPTIONS.find(o => o.value === mode)?.label ?? String(mode);
  void runControl(
    "track",
    { type: "ptz_track", mode },
    () => {
      controls.trackMode = mode;
    },
    () => {
      controls.trackMode = prev;
    },
    `自动追踪：${label}`,
  );
}

const cryLevel = computed<CryLevel>({
  get: () => controls.cryLevel,
  set: value => setCryLevel(value),
});

function setCryLevel(level: CryLevel): void {
  const prev = controls.cryLevel;
  const label = CRY_OPTIONS.find(o => o.value === level)?.label ?? String(level);
  void runControl(
    "cry",
    { type: "cry_sensitivity", level },
    () => {
      controls.cryLevel = level;
    },
    () => {
      controls.cryLevel = prev;
    },
    `哭声灵敏度：${label}`,
  );
}

function setSleepTracking(enabled: boolean): void {
  const prev = controls.sleepTracking;
  void runControl(
    "sleep",
    { type: "sleep_tracking", enabled },
    () => {
      controls.sleepTracking = enabled;
    },
    () => {
      controls.sleepTracking = prev;
    },
    enabled ? "睡眠监测已开启" : "睡眠监测已关闭",
  );
}

function setFlip(axis: FlipAxis, enabled: boolean): void {
  const key = axis === "horizontal" ? "flipH" : "flipV";
  const prev = controls[key];
  const label = axis === "horizontal" ? "水平翻转" : "垂直翻转";
  void runControl(
    key,
    { type: "flip", axis, enabled },
    () => {
      controls[key] = enabled;
    },
    () => {
      controls[key] = prev;
    },
    enabled ? `${label}已开启` : `${label}已关闭`,
  );
}

function setLed(enabled: boolean): void {
  const prev = controls.led;
  void runControl(
    "led",
    { type: "led", enabled },
    () => {
      controls.led = enabled;
    },
    () => {
      controls.led = prev;
    },
    enabled ? "指示灯已开启" : "指示灯已关闭",
  );
}

function setWatermark(enabled: boolean): void {
  const prev = controls.watermark;
  void runControl(
    "watermark",
    { type: "watermark", disabled: !enabled },
    () => {
      controls.watermark = enabled;
    },
    () => {
      controls.watermark = prev;
    },
    enabled ? "画面水印已开启" : "画面水印已关闭",
  );
}

async function movePtz(direction: PtzDirection): Promise<void> {
  if (!ensureControllable()) return;
  if (activeDir.value) return;
  const epoch = controlEpoch;
  activeDir.value = direction;
  try {
    const res = await sendCommand(props.deviceId, { type: "ptz", direction });
    if (epoch === controlEpoch) reportResult(res, `云台 · ${PTZ_LABEL[direction]}`);
  } catch (err) {
    if (epoch === controlEpoch) toast.error(describeError(err));
  } finally {
    window.setTimeout(() => {
      // After a device switch `resetControls()` already cleared `activeDir`; don't clear a
      // newer in-flight PTZ highlight that may have started on the new device.
      if (epoch !== controlEpoch) return;
      activeDir.value = null;
    }, 350);
  }
}
</script>

<template>
  <div class="live">
    <header class="topbar">
      <button class="btn btn--ghost btn--sm" type="button" @click="navigate(routes.devices)">
        <Icon name="back" :size="16" />
        <span>设备列表</span>
      </button>

      <div class="live__title">
        <h1 class="live__name">{{ deviceName }}</h1>
        <span v-if="device" class="badge" :class="isOnline ? 'badge--success' : 'badge--muted'">
          <span class="dot" :class="{ 'dot--on': isOnline }" />
          {{ isOnline ? "在线" : "离线" }}
        </span>
        <span v-if="protocolLabel" class="badge badge--muted">{{ protocolLabel }}</span>
        <span v-if="IS_MOCK" class="badge badge--accent">演示模式</span>
      </div>

      <div class="topbar__spacer" />

      <button
        v-if="!device || device.protocol === 'tencent'"
        class="btn btn--ghost btn--sm"
        type="button"
        @click="navigate(routes.playback(props.deviceId))"
      >
        <Icon name="history" :size="16" />
        <span>录像回放</span>
      </button>

      <SegmentedControl v-model="quality" :options="qualityOptions" aria-label="清晰度" class="live__quality" />
    </header>

    <main class="live__layout">
      <!-- ---------- video stage ---------- -->
      <section class="card stage">
        <div ref="stageFrameEl" class="stage__frame">
          <video
            ref="videoEl"
            class="stage__video"
            autoplay
            muted
            playsinline
            @playing="onVideoPlaying"
            @waiting="onVideoWaiting"
            @error="onVideoError"
            @dblclick="toggleFullscreen"
            @webkitbeginfullscreen="syncFullscreenState"
            @webkitendfullscreen="syncFullscreenState"
          />

          <div v-if="IS_MOCK && view === 'playing'" class="stage__mock" aria-hidden="true">
            <div class="stage__mock-label">
              <Icon name="baby" :size="28" />
              <span>模拟画面 · 演示模式</span>
            </div>
          </div>

          <div v-if="view === 'connecting'" class="stage__overlay">
            <span class="spinner" />
            <h2>正在连接摄像头…</h2>
            <p class="stage__hint">{{ deviceName }} · {{ qualityLabel }}</p>
          </div>

          <div v-else-if="view === 'paused'" class="stage__overlay">
            <button class="btn btn--primary btn--lg" type="button" @click="resumePlayback">
              <Icon name="play" :size="18" />
              <span>开始播放</span>
            </button>
            <p class="stage__hint">浏览器已阻止自动播放，点击按钮开始观看</p>
          </div>

          <div v-else-if="view === 'error'" class="stage__overlay stage__overlay--error">
            <Icon name="error" :size="40" />
            <h2>无法播放</h2>
            <p class="stage__msg">{{ errorMessage }}</p>
            <button class="btn btn--primary" type="button" @click="reconnect">
              <Icon name="refresh" :size="16" />
              <span>重试</span>
            </button>
          </div>

          <div v-else-if="view === 'disconnected'" class="stage__overlay stage__overlay--warn">
            <Icon name="video-off" :size="40" />
            <h2>{{ disconnectTitle }}</h2>
            <p class="stage__msg">{{ disconnectMessage }}</p>
            <button class="btn btn--primary" type="button" @click="reconnect">
              <Icon name="refresh" :size="16" />
              <span>重新连接</span>
            </button>
          </div>

          <div v-else-if="view === 'unsupported'" class="stage__overlay stage__overlay--warn">
            <Icon name="video-off" :size="40" />
            <h2>该设备为旧版 TUTK 协议，当前网页版暂不支持直播</h2>
            <p class="stage__msg">您仍可以在手机 App 中观看，或通过右侧面板向设备发送控制指令</p>
          </div>

          <div v-if="view === 'playing' && buffering" class="stage__buffering">
            <span class="spinner" />
          </div>

          <div v-if="view === 'playing' || view === 'paused'" class="hud">
            <span class="hud__live"><span class="hud__pulse" />LIVE</span>
            <span class="hud__meta">
              {{ qualityLabel }}<template v-if="resolution"> · {{ resolution }}</template>
            </span>
            <span class="hud__spacer" />
            <span class="hud__meta">{{ clock }}</span>
            <VolumeControl v-model:muted="muted" v-model:volume="volume" />
            <button
              class="hud__btn"
              type="button"
              :aria-label="isFullscreen ? '退出全屏' : '全屏'"
              :title="isFullscreen ? '退出全屏' : '全屏'"
              @click="toggleFullscreen"
            >
              <Icon :name="isFullscreen ? 'minimize' : 'maximize'" :size="18" />
            </button>
          </div>
        </div>

        <p class="stage__caption">
          <Icon name="lock" :size="14" />
          <span>视频流经本地网关（127.0.0.1:19000）转发；浏览器仅使用会话 Cookie，不接触任何设备凭据。</span>
        </p>
      </section>

      <!-- ---------- control panel ---------- -->
      <aside class="card panel">
        <div class="panel__head">
          <h2>摄像头控制</h2>
          <span class="panel__sub">
            <template v-if="!canControl">只读共享设备</template>
            <template v-else-if="!isOnline">设备当前离线，指令可能无法送达</template>
            <template v-else>指令经本地网关转发至设备</template>
          </span>
        </div>

        <p v-if="!canControl" class="panel__readonly">
          <Icon name="lock" :size="16" />
          <span>{{ READONLY_MESSAGE }}</span>
        </p>

        <section class="ctl">
          <h3 class="ctl__title"><Icon name="scan" :size="16" />云台控制</h3>
          <div class="dpad" role="group" aria-label="云台方向控制">
            <span />
            <button
              type="button"
              class="dpad__btn"
              :class="{ 'is-active': activeDir === 'UP' }"
              :disabled="activeDir !== null || !canControl"
              aria-label="云台向上"
              @click="movePtz('UP')"
            >
              <Icon name="chevron-up" :size="22" />
            </button>
            <span />
            <button
              type="button"
              class="dpad__btn"
              :class="{ 'is-active': activeDir === 'LEFT' }"
              :disabled="activeDir !== null || !canControl"
              aria-label="云台向左"
              @click="movePtz('LEFT')"
            >
              <Icon name="chevron-left" :size="22" />
            </button>
            <div class="dpad__center" aria-hidden="true"><Icon name="video" :size="18" /></div>
            <button
              type="button"
              class="dpad__btn"
              :class="{ 'is-active': activeDir === 'RIGHT' }"
              :disabled="activeDir !== null || !canControl"
              aria-label="云台向右"
              @click="movePtz('RIGHT')"
            >
              <Icon name="chevron-right" :size="22" />
            </button>
            <span />
            <button
              type="button"
              class="dpad__btn"
              :class="{ 'is-active': activeDir === 'DOWN' }"
              :disabled="activeDir !== null || !canControl"
              aria-label="云台向下"
              @click="movePtz('DOWN')"
            >
              <Icon name="chevron-down" :size="22" />
            </button>
            <span />
          </div>
        </section>

        <section class="ctl">
          <h3 class="ctl__title"><Icon name="bulb" :size="16" />画面与侦测</h3>

          <div class="ctl__row">
            <div class="ctl__text">
              <span class="ctl__label">强制彩色</span>
              <span class="ctl__desc">开启后强制彩色画面；关闭后由设备自动切换（FORCE_RGB）</span>
            </div>
            <Switch
              :model-value="forceColor"
              :busy="busy.night"
              :disabled="!canControl"
              label="强制彩色"
              @update:model-value="setForceColor"
            />
          </div>

          <div class="ctl__row">
            <div class="ctl__text">
              <span class="ctl__label">自动追踪</span>
              <span class="ctl__desc">镜头跟随人物或宝宝移动</span>
            </div>
            <SegmentedControl v-model="trackMode" :options="TRACK_OPTIONS" :disabled="busy.track || !canControl" size="sm" aria-label="自动追踪" />
          </div>

          <div class="ctl__row">
            <div class="ctl__text">
              <span class="ctl__label">哭声灵敏度</span>
              <span class="ctl__desc">检测到哭声时向手机推送提醒</span>
            </div>
            <SegmentedControl v-model="cryLevel" :options="CRY_OPTIONS" :disabled="busy.cry || !canControl" size="sm" aria-label="哭声灵敏度" />
          </div>

          <div class="ctl__row">
            <div class="ctl__text">
              <span class="ctl__label">睡眠监测</span>
              <span class="ctl__desc">检测宝宝入睡与醒来，生成睡眠报告</span>
            </div>
            <Switch :model-value="controls.sleepTracking" :busy="busy.sleep" :disabled="!canControl" label="睡眠监测" @update:model-value="setSleepTracking" />
          </div>

          <div class="ctl__row">
            <div class="ctl__text">
              <span class="ctl__label">画面水印</span>
              <span class="ctl__desc">在画面角落显示时间水印</span>
            </div>
            <Switch :model-value="controls.watermark" :busy="busy.watermark" :disabled="!canControl" label="画面水印" @update:model-value="setWatermark" />
          </div>
        </section>

        <section class="ctl">
          <h3 class="ctl__title"><Icon name="flip" :size="16" />翻转与指示灯</h3>

          <div class="ctl__row">
            <div class="ctl__text">
              <span class="ctl__label">水平翻转</span>
              <span class="ctl__desc">左右镜像画面，适合吊装</span>
            </div>
            <Switch :model-value="controls.flipH" :busy="busy.flipH" :disabled="!canControl" label="水平翻转" @update:model-value="v => setFlip('horizontal', v)" />
          </div>

          <div class="ctl__row">
            <div class="ctl__text">
              <span class="ctl__label">垂直翻转</span>
              <span class="ctl__desc">上下颠倒画面，适合吊装</span>
            </div>
            <Switch :model-value="controls.flipV" :busy="busy.flipV" :disabled="!canControl" label="垂直翻转" @update:model-value="v => setFlip('vertical', v)" />
          </div>

          <div class="ctl__row">
            <div class="ctl__text">
              <span class="ctl__label">指示灯</span>
              <span class="ctl__desc">设备前面的状态指示灯</span>
            </div>
            <Switch :model-value="controls.led" :busy="busy.led" :disabled="!canControl" label="指示灯" @update:model-value="setLed" />
          </div>
        </section>
      </aside>
    </main>
  </div>
</template>

<style scoped>
.live {
  min-height: 100dvh;
}

.live__title {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.live__name {
  font-size: 18px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.live__quality {
  flex-shrink: 0;
}

.live__layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 380px;
  gap: 20px;
  align-items: start;
  width: min(100%, 1440px);
  margin: 0 auto;
  padding: 20px 24px 48px;
}

/* ---------- stage ---------- */
.stage {
  display: grid;
  gap: 12px;
  padding: 14px;
}

.stage__frame {
  position: relative;
  aspect-ratio: 16 / 9;
  border-radius: 12px;
  overflow: hidden;
  background: #000;
}

/* Container fullscreen (W3C + legacy WebKit): fill the screen, drop the 16:9 box and radius.
   Inside it the <video> keeps `object-fit: contain`, and the HUD (absolute, z-index 2) stays
   on top of the picture because the frame itself is the top-layer element. */
.stage__frame:fullscreen,
.stage__frame:-webkit-full-screen {
  width: 100%;
  height: 100%;
  aspect-ratio: auto;
  border-radius: 0;
  background: #000;
}

.stage__video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}

.stage__overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  text-align: center;
  color: var(--text-2);
  background: radial-gradient(ellipse at center, rgba(16, 24, 32, 0.8), rgba(8, 11, 16, 0.94));
}

.stage__overlay h2 {
  font-size: 18px;
  font-weight: 600;
  color: var(--text);
  max-width: 560px;
  line-height: 1.4;
}

.stage__msg {
  font-size: 14px;
  max-width: 480px;
  line-height: 1.6;
}

.stage__hint {
  font-size: 13px;
  color: var(--text-3);
}

.stage__overlay .btn {
  margin-top: 8px;
}

.stage__overlay--error > .icon {
  color: var(--danger);
}

.stage__overlay--warn > .icon {
  color: var(--warning);
}

.stage__buffering {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.28);
  pointer-events: none;
}

.hud {
  position: absolute;
  z-index: 2;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 28px 14px 12px;
  background: linear-gradient(to top, rgba(0, 0, 0, 0.68), transparent);
  color: #fff;
  font-size: 13px;
  pointer-events: none;
}

.hud > * {
  pointer-events: auto;
}

.hud__live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(239, 68, 68, 0.92);
  font-weight: 700;
  font-size: 12px;
  letter-spacing: 0.05em;
}

.hud__pulse {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #fff;
  animation: pulse 1.4s ease-in-out infinite;
}

.hud__meta {
  color: rgba(255, 255, 255, 0.88);
  font-variant-numeric: tabular-nums;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6);
}

.hud__spacer {
  flex: 1;
}

.hud__btn {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(0, 0, 0, 0.45);
  color: #fff;
}

.hud__btn:hover {
  background: rgba(0, 0, 0, 0.7);
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.4;
    transform: scale(0.8);
  }
}

.stage__caption {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-3);
}

/* mock feed (VITE_MOCK=1) */
.stage__mock {
  position: absolute;
  inset: 0;
  overflow: hidden;
  background: radial-gradient(120% 90% at 30% 30%, #143b3f 0%, #0d2a33 45%, #070f14 100%);
}

.stage__mock::before,
.stage__mock::after {
  content: "";
  position: absolute;
  width: 44%;
  aspect-ratio: 1;
  border-radius: 50%;
  filter: blur(48px);
  opacity: 0.55;
  animation: drift 14s ease-in-out infinite alternate;
}

.stage__mock::before {
  left: 8%;
  top: 16%;
  background: rgba(45, 212, 191, 0.55);
}

.stage__mock::after {
  right: 10%;
  bottom: 6%;
  background: rgba(56, 189, 248, 0.5);
  animation-delay: -7s;
}

.stage__mock-label {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 18px 26px;
  border-radius: 14px;
  border: 1px dashed rgba(255, 255, 255, 0.22);
  background: rgba(0, 0, 0, 0.32);
  backdrop-filter: blur(6px);
  color: rgba(255, 255, 255, 0.82);
  font-size: 14px;
  letter-spacing: 0.04em;
  white-space: nowrap;
}

@keyframes drift {
  from {
    transform: translate3d(-6%, -4%, 0) scale(1);
  }
  to {
    transform: translate3d(8%, 6%, 0) scale(1.12);
  }
}

/* ---------- control panel ---------- */
.panel {
  position: sticky;
  top: 84px;
  display: grid;
  gap: 16px;
  padding: 18px;
}

.panel__head h2 {
  font-size: 16px;
  font-weight: 600;
}

.panel__sub {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  color: var(--text-3);
}

.panel__readonly {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--warning-soft);
  border: 1px solid rgba(251, 191, 36, 0.3);
  color: var(--warning);
  font-size: 13px;
  line-height: 1.5;
}

.panel__readonly .icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.ctl {
  display: grid;
  gap: 4px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}

.ctl__title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-2);
  letter-spacing: 0.02em;
}

.ctl__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding: 6px 0;
}

.ctl__text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.ctl__label {
  font-size: 14px;
  color: var(--text);
}

.ctl__desc {
  margin-top: 1px;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.4;
}

.dpad {
  display: grid;
  grid-template-columns: repeat(3, 56px);
  grid-template-rows: repeat(3, 56px);
  gap: 8px;
  margin: 10px auto 6px;
  justify-content: center;
}

.dpad__btn {
  display: grid;
  place-items: center;
  border-radius: 16px;
  border: 1px solid var(--border-strong);
  background: var(--panel-2);
  color: var(--text);
  transition: background-color 0.12s ease, border-color 0.12s ease, transform 0.06s ease, color 0.12s ease;
}

.dpad__btn:hover:not(:disabled) {
  background: var(--panel-3);
  border-color: var(--accent);
}

.dpad__btn:active:not(:disabled),
.dpad__btn.is-active {
  transform: scale(0.94);
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
}

.dpad__btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.dpad__center {
  display: grid;
  place-items: center;
  margin: 6px;
  border-radius: 50%;
  background: radial-gradient(circle at 30% 30%, var(--panel-3), var(--panel));
  border: 1px solid var(--border);
  color: var(--text-3);
}

/* ---------- responsive ---------- */
@media (max-width: 1100px) {
  .live__layout {
    grid-template-columns: 1fr;
    padding: 16px 16px 40px;
  }

  .panel {
    position: static;
  }
}

@media (max-width: 720px) {
  /* The wrapped header is tall on phones — let it scroll away instead of pinning. */
  .live .topbar {
    position: static;
    backdrop-filter: none;
  }

  .live__quality {
    width: 100%;
  }

  .live__quality :deep(.seg) {
    display: flex;
    width: 100%;
  }

  .live__quality :deep(.seg__btn) {
    flex: 1;
    padding: 0 6px;
  }

  .stage__frame {
    aspect-ratio: 4 / 3;
  }

  .stage__overlay h2 {
    font-size: 15px;
  }
}
</style>
