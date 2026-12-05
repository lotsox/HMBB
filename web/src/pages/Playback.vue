<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import mpegts from "mpegts.js";
import {
  ApiError,
  describeError,
  getPlaybackRecords,
  getPlaybackStream,
  getWebdavStatus,
  IS_MOCK,
  savePlaybackToWebdav,
  sendCommand,
  testWebdav,
} from "../api";
import Icon from "../components/Icon.vue";
import SegmentedControl from "../components/SegmentedControl.vue";
import VolumeControl from "../components/VolumeControl.vue";
import { useToasts } from "../composables/useToast";
import { navigate, routes } from "../router";
import { devicesState, findDevice, loadDevices } from "../store";
import {
  PROTOCOL_LABEL,
  type PlaybackEvent,
  type PlaybackSegment,
  type PlaybackSpeed,
  type SegmentOption,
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
const canControl = computed(() => device.value?.canControl !== false);

/* ------------------------------------------------------------------ */
/* Records index state                                                  */
/* ------------------------------------------------------------------ */

type IndexState = "loading" | "ready" | "empty" | "unsupported" | "error";

const indexState = ref<IndexState>("loading");
const indexError = ref("");
const gmZone = ref(8);
const dates = ref<string[]>([]);
const segments = ref<PlaybackSegment[]>([]);
const events = ref<PlaybackEvent[]>([]);
const selectedDate = ref("");

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, "0");
}

/** Format a Unix-seconds timestamp in the camera's UTC offset (`gmZone`). */
function toCameraDateParts(unixSec: number, offsetHours: number): {
  dateStr: string;
  timeStr: string;
  secondsInDay: number;
} {
  const shiftedMs = (unixSec + Math.round(offsetHours * 3600)) * 1000;
  const d = new Date(shiftedMs);
  const year = d.getUTCFullYear();
  const month = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  const hh = d.getUTCHours();
  const mm = d.getUTCMinutes();
  const ss = d.getUTCSeconds();
  return {
    dateStr: `${year}-${month}-${day}`,
    timeStr: `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`,
    secondsInDay: hh * 3600 + mm * 60 + ss,
  };
}

function dayStartUnix(dateStr: string, offsetHours: number): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const utcMidnightMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0);
  return Math.floor(utcMidnightMs / 1000) - Math.round(offsetHours * 3600);
}

function formatDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}小时${m}分`;
  if (m > 0) return s > 0 ? `${m}分${s}秒` : `${m}分钟`;
  return `${s}秒`;
}

function formatClockTime(unixSec: number): string {
  return toCameraDateParts(unixSec, gmZone.value).timeStr;
}

function formatDateTime(unixSec: number): string {
  const p = toCameraDateParts(unixSec, gmZone.value);
  return `${p.dateStr} ${p.timeStr}`;
}

const dayBounds = computed(() => {
  const start = dayStartUnix(selectedDate.value, gmZone.value);
  if (start === null) return null;
  return { start, end: start + 86400 };
});

const daySegments = computed(() => {
  const bounds = dayBounds.value;
  if (!bounds) return [];
  return segments.value
    .filter(seg => seg.endTime > bounds.start && seg.startTime < bounds.end)
    .sort((a, b) => b.startTime - a.startTime);
});

const dayEvents = computed(() => {
  const bounds = dayBounds.value;
  if (!bounds) return [];
  return events.value
    .filter(ev => ev.timestamp >= bounds.start && ev.timestamp < bounds.end)
    .sort((a, b) => b.timestamp - a.timestamp);
});

interface TimelineBar {
  key: string;
  leftPct: number;
  widthPct: number;
  startTime: number;
  endTime: number;
  label: string;
}

const timelineBars = computed<TimelineBar[]>(() => {
  const bounds = dayBounds.value;
  if (!bounds) return [];
  return daySegments.value.map((seg, idx) => {
    const clampedStart = Math.max(seg.startTime, bounds.start);
    const clampedEnd = Math.min(seg.endTime, bounds.end);
    const leftPct = ((clampedStart - bounds.start) / 86400) * 100;
    const widthPct = Math.max(((clampedEnd - clampedStart) / 86400) * 100, 0.35);
    return {
      key: `${seg.startTime}-${idx}`,
      leftPct,
      widthPct,
      startTime: clampedStart,
      endTime: clampedEnd,
      label: `${formatClockTime(clampedStart)} - ${formatClockTime(clampedEnd)}`,
    };
  });
});

/* ------------------------------------------------------------------ */
/* Player & playback state                                              */
/* ------------------------------------------------------------------ */

type PlayerView = "idle" | "connecting" | "playing" | "paused" | "disconnected" | "error";

const view = ref<PlayerView>("idle");
const errorMessage = ref("");
const disconnectTitle = ref("回放流已断开");
const disconnectMessage = ref("请重新选择时间点或点击重试");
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

const activeStartTime = ref<number | null>(null);
const videoElapsedSec = ref(0);
const speed = ref<PlaybackSpeed>(1);
const speedBusy = ref(false);

const SPEED_OPTIONS: ReadonlyArray<SegmentOption<PlaybackSpeed>> = [
  { value: 1, label: "1x" },
  { value: 2, label: "2x" },
  { value: 4, label: "4x" },
];

const playheadSec = computed<number | null>(() => {
  if (activeStartTime.value === null) return null;
  return activeStartTime.value + Math.floor(videoElapsedSec.value * speed.value);
});

const playheadPct = computed<number | null>(() => {
  const bounds = dayBounds.value;
  const head = playheadSec.value;
  if (!bounds || head === null || head < bounds.start || head > bounds.end) return null;
  return ((head - bounds.start) / 86400) * 100;
});

let player: mpegts.Player | null = null;
let loadSeq = 0;
let playSeq = 0;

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
      // ignore teardown errors
    }
  }
  const video = videoEl.value;
  if (video) {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // ignore
    }
  }
  resolution.value = "";
  buffering.value = false;
  videoElapsedSec.value = 0;
}

interface PlayerErrorInfo {
  code?: number;
  statusCode?: number;
  msg?: string;
}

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
      autoCleanupSourceBuffer: true,
    },
  );
  player = p;

  let failed = false;
  const fail = (kind: "disconnected" | "relay" | "codec" = "disconnected"): void => {
    if (failed || seq !== playSeq) return;
    failed = true;
    window.setTimeout(() => {
      if (player === p) teardownPlayer();
    }, 0);
    if (kind === "relay") {
      disconnectTitle.value = "本地视频中继不可达";
      disconnectMessage.value =
        "本地 XP2P 中继未启动或不可达（默认 127.0.0.1:19001），请确认中继已运行";
    } else if (kind === "codec") {
      disconnectTitle.value = "浏览器不支持 H.265/HEVC 视频解码";
      disconnectMessage.value =
        "摄像头录像为 H.265/HEVC 编码，请开启浏览器硬件加速或使用支持 HEVC 的 Chrome / Edge";
    } else {
      disconnectTitle.value = "回放已结束或断开";
      disconnectMessage.value = "请选择其他时间点或点击重新播放";
    }
    view.value = "disconnected";
  };

  p.on(mpegts.Events.ERROR, (errType: string, errDetail: string, info?: PlayerErrorInfo) => {
    console.warn("[mpegts-playback] 播放错误:", errType, errDetail, info);
    if (isRelayUnavailable(errType, info)) fail("relay");
    else if (isCodecUnsupported(errType, errDetail)) fail("codec");
    else fail("disconnected");
  });
  p.on(mpegts.Events.LOADING_COMPLETE, () => {
    fail("disconnected");
  });
  p.on(mpegts.Events.MEDIA_INFO, (info: { width?: number; height?: number } | null) => {
    if (info?.width && info?.height) resolution.value = `${info.width}×${info.height}`;
  });

  video.muted = muted.value;
  video.volume = volume.value / 100;
  p.attachMediaElement(video);
  p.load();
  Promise.resolve(p.play()).catch((err: unknown) => {
    if (seq !== playSeq) return;
    if (err instanceof Error && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
      view.value = "paused";
    }
  });
}

async function playAt(startTimeSec: number): Promise<void> {
  const ts = Math.floor(startTimeSec);
  const seq = ++playSeq;
  teardownPlayer();
  activeStartTime.value = ts;
  saveStartTime.value = ts;
  view.value = "connecting";
  errorMessage.value = "";

  try {
    const res = await getPlaybackStream(props.deviceId, ts);
    if (seq !== playSeq) return;

    if (IS_MOCK) {
      view.value = "playing";
      return;
    }

    if (!mpegts.isSupported()) {
      view.value = "error";
      errorMessage.value = "当前浏览器不支持 FLV 回放，请使用 Chrome / Edge 等现代浏览器";
      return;
    }

    attachPlayer(res.streamUrl, seq);
    if (speed.value !== 1 && canControl.value) {
      window.setTimeout(() => {
        if (seq === playSeq) void applySpeed(speed.value, true);
      }, 600);
    }
  } catch (err) {
    if (seq !== playSeq) return;
    view.value = "error";
    errorMessage.value = err instanceof ApiError ? err.message : describeError(err);
  }
}

async function applySpeed(nextSpeed: PlaybackSpeed, silent = false): Promise<void> {
  if (!canControl.value) {
    toast.warning("当前为只读共享设备，无法调整倍速");
    speed.value = 1;
    return;
  }
  if (speedBusy.value) return;
  speedBusy.value = true;
  try {
    await sendCommand(props.deviceId, { type: "playback_speed", speed: nextSpeed });
    if (!silent) toast.success(`回放倍速已切换为 ${nextSpeed}x`);
  } catch (err) {
    if (!silent) toast.error(describeError(err));
  } finally {
    speedBusy.value = false;
  }
}

watch(speed, value => {
  if (activeStartTime.value === null) return;
  void applySpeed(value);
});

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

function onVideoTimeUpdate(): void {
  const video = videoEl.value;
  if (video && Number.isFinite(video.currentTime)) {
    videoElapsedSec.value = video.currentTime;
  }
}

function onVideoError(): void {
  if (!player) return;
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

function onTimelineClick(event: MouseEvent): void {
  const bounds = dayBounds.value;
  const target = event.currentTarget as HTMLElement | null;
  if (!bounds || !target) return;
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const clickedTs = Math.floor(bounds.start + ratio * 86400);

  // If clicked inside a recorded segment, seek right there; otherwise snap to nearest segment.
  const hit = daySegments.value.find(seg => clickedTs >= seg.startTime && clickedTs <= seg.endTime);
  if (hit) {
    void playAt(clickedTs);
    return;
  }
  if (daySegments.value.length === 0) return;
  let nearest = daySegments.value[0]!;
  let minDist = Math.abs(clickedTs - nearest.startTime);
  for (const seg of daySegments.value) {
    const dist = Math.min(Math.abs(clickedTs - seg.startTime), Math.abs(clickedTs - seg.endTime));
    if (dist < minDist) {
      minDist = dist;
      nearest = seg;
    }
  }
  toast.info(`已定位到最近录像片段：${formatClockTime(nearest.startTime)}`);
  void playAt(nearest.startTime);
}

/* ------------------------------------------------------------------ */
/* Fullscreen                                                           */
/* ------------------------------------------------------------------ */

type FullscreenMode = "none" | "standard" | "webkit-container" | "webkit-video";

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
      // ignore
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
    const webkitReq = (stage as WebkitHTMLElement | null)?.webkitRequestFullscreen;
    if (stage && webkitReq) {
      await webkitReq.call(stage);
      syncFullscreenState();
      return;
    }
    if (video?.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
      return;
    }
    toast.warning("当前浏览器不支持全屏播放");
  } catch {
    syncFullscreenState();
    toast.warning("无法进入全屏播放");
  }
}

/* ------------------------------------------------------------------ */
/* Video saving (bounded FLV clip download)                             */
/* ------------------------------------------------------------------ */

const saveStartTime = ref<number | null>(null);
const saveDurationSec = ref<number>(60);
const saving = ref(false);

const DURATION_OPTIONS: ReadonlyArray<SegmentOption<number>> = [
  { value: 60, label: "1分钟" },
  { value: 180, label: "3分钟" },
  { value: 300, label: "5分钟" },
  { value: 600, label: "10分钟" },
];

function syncSaveToPlayhead(): void {
  if (playheadSec.value !== null) {
    saveStartTime.value = playheadSec.value;
    toast.info(`保存起点已同步为 ${formatDateTime(playheadSec.value)}`);
  }
}

async function downloadClip(startSec: number, durationSec: number): Promise<void> {
  if (saving.value) return;
  const clampedDuration = Math.min(1800, Math.max(10, Math.round(durationSec)));
  saving.value = true;
  try {
    const res = await getPlaybackStream(props.deviceId, startSec);
    if (IS_MOCK) {
      toast.success(`演示模式：已生成 ${formatClockTime(startSec)} 起 ${formatDuration(clampedDuration)} 的录像下载链接`);
      return;
    }
    const url = `${res.downloadUrl}&duration=${encodeURIComponent(String(clampedDuration))}`;
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `hmbb-playback-${Math.floor(startSec)}-${clampedDuration}s.flv`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    toast.success(
      `开始保存 ${formatClockTime(startSec)} 起 ${formatDuration(clampedDuration)} 的回放视频（.flv）`,
    );
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : describeError(err));
  } finally {
    saving.value = false;
  }
}

function saveCurrentSelection(): void {
  const start = saveStartTime.value ?? playheadSec.value ?? daySegments.value[0]?.startTime;
  if (!start) {
    toast.warning("请先选择一个有录像的时间点");
    return;
  }
  void downloadClip(start, saveDurationSec.value);
}

function saveSegment(seg: PlaybackSegment): void {
  const duration = Math.min(1800, Math.max(10, seg.endTime - seg.startTime));
  void downloadClip(seg.startTime, duration);
}

/* ------------------------------------------------------------------ */
/* WebDAV saving & configuration                                        */
/* ------------------------------------------------------------------ */

const WEBDAV_STORAGE_KEY = "hmbb:webdav";

interface SavedWebdavPrefs {
  url: string;
  username: string;
  password: string;
  basePath: string;
  remember: boolean;
  useServerConfig: boolean;
}

function loadWebdavPrefs(): SavedWebdavPrefs {
  try {
    const raw = window.localStorage.getItem(WEBDAV_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SavedWebdavPrefs>;
      return {
        url: typeof parsed.url === "string" ? parsed.url : "",
        username: typeof parsed.username === "string" ? parsed.username : "",
        password: typeof parsed.password === "string" ? parsed.password : "",
        basePath: typeof parsed.basePath === "string" && parsed.basePath ? parsed.basePath : "/hmbb-playback",
        remember: parsed.remember !== false,
        useServerConfig: Boolean(parsed.useServerConfig),
      };
    }
  } catch {
    // ignore invalid localStorage data
  }
  return {
    url: "",
    username: "",
    password: "",
    basePath: "/hmbb-playback",
    remember: true,
    useServerConfig: false,
  };
}

const initialWebdav = loadWebdavPrefs();
const webdavUrl = ref(initialWebdav.url);
const webdavUser = ref(initialWebdav.username);
const webdavPass = ref(initialWebdav.password);
const webdavBasePath = ref(initialWebdav.basePath);
const webdavRemember = ref(initialWebdav.remember);
const webdavUseServer = ref(initialWebdav.useServerConfig);
const webdavServerConfigured = ref(false);
const webdavSettingsOpen = ref(false);
const webdavTesting = ref(false);
const webdavSaving = ref(false);
const webdavLastSaved = ref("");

function persistWebdavPrefs(): void {
  try {
    if (!webdavRemember.value) {
      window.localStorage.removeItem(WEBDAV_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(
      WEBDAV_STORAGE_KEY,
      JSON.stringify({
        url: webdavUrl.value.trim(),
        username: webdavUser.value.trim(),
        password: webdavPass.value,
        basePath: webdavBasePath.value.trim() || "/hmbb-playback",
        remember: true,
        useServerConfig: webdavUseServer.value,
      }),
    );
  } catch {
    // ignore storage errors
  }
}

watch([webdavUrl, webdavUser, webdavPass, webdavBasePath, webdavRemember, webdavUseServer], persistWebdavPrefs);

function buildWebdavPayload() {
  return {
    url: webdavUrl.value.trim(),
    username: webdavUser.value.trim(),
    password: webdavPass.value,
    basePath: webdavBasePath.value.trim() || "/hmbb-playback",
    useServerConfig: webdavUseServer.value,
  };
}

async function initWebdavStatus(): Promise<void> {
  try {
    const status = await getWebdavStatus();
    webdavServerConfigured.value = status.serverConfigured;
    if (status.serverConfigured && !webdavUrl.value.trim()) {
      webdavUseServer.value = true;
    }
  } catch {
    // non-fatal
  }
}

async function runWebdavTest(): Promise<void> {
  if (webdavTesting.value) return;
  webdavTesting.value = true;
  try {
    const res = await testWebdav(buildWebdavPayload());
    toast.success(res.message || "WebDAV 连接成功");
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : describeError(err));
  } finally {
    webdavTesting.value = false;
  }
}

async function saveToWebdav(startSec: number, durationSec: number): Promise<void> {
  if (webdavSaving.value) return;
  if (!webdavUseServer.value && !webdavUrl.value.trim()) {
    webdavSettingsOpen.value = true;
    toast.warning("请先填写 WebDAV 服务器地址");
    return;
  }
  const clampedDuration = Math.min(1800, Math.max(10, Math.round(durationSec)));
  webdavSaving.value = true;
  webdavLastSaved.value = "";
  try {
    const res = await savePlaybackToWebdav(props.deviceId, startSec, clampedDuration, buildWebdavPayload());
    const sizeMb = (res.bytes / (1024 * 1024)).toFixed(2);
    webdavLastSaved.value = `${res.remotePath} (${sizeMb} MB)`;
    toast.success(`已保存到 WebDAV：${res.remotePath}`);
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : describeError(err));
  } finally {
    webdavSaving.value = false;
  }
}

function saveCurrentToWebdav(): void {
  const start = saveStartTime.value ?? playheadSec.value ?? daySegments.value[0]?.startTime;
  if (!start) {
    toast.warning("请先选择一个有录像的时间点");
    return;
  }
  void saveToWebdav(start, saveDurationSec.value);
}

function saveSegmentToWebdav(seg: PlaybackSegment): void {
  const duration = Math.min(1800, Math.max(10, seg.endTime - seg.startTime));
  void saveToWebdav(seg.startTime, duration);
}

/* ------------------------------------------------------------------ */
/* Load records index                                                   */
/* ------------------------------------------------------------------ */

async function loadRecords(): Promise<void> {
  const seq = ++loadSeq;
  indexState.value = "loading";
  indexError.value = "";

  if (devicesState.value !== "ready") {
    try {
      await loadDevices();
    } catch {
      // let getPlaybackRecords surface gateway error
    }
  }
  if (seq !== loadSeq) return;

  try {
    const res = await getPlaybackRecords(props.deviceId);
    if (seq !== loadSeq) return;

    if (res.mode === "tutk") {
      indexState.value = "unsupported";
      return;
    }

    gmZone.value = typeof res.gmZone === "number" ? res.gmZone : 8;
    dates.value = res.dates ?? [];
    segments.value = res.segments ?? [];
    events.value = res.events ?? [];

    if (res.empty || dates.value.length === 0 || segments.value.length === 0) {
      indexState.value = "empty";
      selectedDate.value = "";
      return;
    }

    indexState.value = "ready";
    if (!selectedDate.value || !dates.value.includes(selectedDate.value)) {
      selectedDate.value = dates.value[0]!;
    }

    // Automatically start playing the latest recorded segment if nothing is playing yet.
    if (activeStartTime.value === null && daySegments.value.length > 0) {
      const latest = daySegments.value[0]!;
      const autoStart = Math.max(latest.startTime, latest.endTime - 60);
      void playAt(autoStart);
    }
  } catch (err) {
    if (seq !== loadSeq) return;
    indexState.value = "error";
    indexError.value = err instanceof ApiError ? err.message : describeError(err);
  }
}

watch(
  () => props.deviceId,
  () => {
    teardownPlayer();
    activeStartTime.value = null;
    saveStartTime.value = null;
    selectedDate.value = "";
    view.value = "idle";
    void loadRecords();
  },
);

onMounted(() => {
  document.addEventListener("fullscreenchange", syncFullscreenState);
  document.addEventListener("webkitfullscreenchange", syncFullscreenState);
  void initWebdavStatus();
  void loadRecords();
});

onBeforeUnmount(() => {
  loadSeq++;
  playSeq++;
  document.removeEventListener("fullscreenchange", syncFullscreenState);
  document.removeEventListener("webkitfullscreenchange", syncFullscreenState);
  teardownPlayer();
});
</script>

<template>
  <div class="pb">
    <header class="topbar">
      <button class="btn btn--ghost btn--sm" type="button" @click="navigate(routes.devices)">
        <Icon name="back" :size="16" />
        <span>设备列表</span>
      </button>

      <div class="pb__title">
        <h1 class="pb__name">{{ deviceName }} · 录像回放</h1>
        <span v-if="device" class="badge" :class="isOnline ? 'badge--success' : 'badge--muted'">
          <span class="dot" :class="{ 'dot--on': isOnline }" />
          {{ isOnline ? "在线" : "离线" }}
        </span>
        <span v-if="protocolLabel" class="badge badge--muted">{{ protocolLabel }}</span>
      </div>

      <div class="topbar__spacer" />

      <button class="btn btn--ghost btn--sm" type="button" @click="navigate(routes.live(props.deviceId))">
        <Icon name="video" :size="16" />
        <span>实时监控</span>
      </button>

      <SegmentedControl
        v-model="speed"
        :options="SPEED_OPTIONS"
        :disabled="speedBusy || !canControl || activeStartTime === null"
        aria-label="回放倍速"
      />
    </header>

    <main class="pb__layout">
      <!-- ---------- playback stage ---------- -->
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
            @timeupdate="onVideoTimeUpdate"
            @error="onVideoError"
            @dblclick="toggleFullscreen"
            @webkitbeginfullscreen="syncFullscreenState"
            @webkitendfullscreen="syncFullscreenState"
          />

          <div v-if="IS_MOCK && view === 'playing'" class="stage__mock" aria-hidden="true">
            <div class="stage__mock-label">
              <Icon name="history" :size="28" />
              <span>模拟回放画面 · {{ playheadSec ? formatDateTime(playheadSec) : "" }}</span>
            </div>
          </div>

          <div v-if="view === 'idle'" class="stage__overlay">
            <Icon name="history" :size="36" />
            <h2>{{ indexState === "loading" ? "正在读取 SD 卡录像索引…" : "请选择右侧时间点开始回放" }}</h2>
            <p class="stage__hint">点击下方时间轴或右侧片段即可立即播放</p>
          </div>

          <div v-else-if="view === 'connecting'" class="stage__overlay">
            <span class="spinner" />
            <h2>正在加载录像回放…</h2>
            <p class="stage__hint">{{ activeStartTime ? formatDateTime(activeStartTime) : "" }}</p>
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
            <h2>回放加载失败</h2>
            <p class="stage__msg">{{ errorMessage }}</p>
            <button
              v-if="activeStartTime !== null"
              class="btn btn--primary"
              type="button"
              @click="playAt(activeStartTime)"
            >
              <Icon name="refresh" :size="16" />
              <span>重试</span>
            </button>
          </div>

          <div v-else-if="view === 'disconnected'" class="stage__overlay stage__overlay--warn">
            <Icon name="video-off" :size="40" />
            <h2>{{ disconnectTitle }}</h2>
            <p class="stage__msg">{{ disconnectMessage }}</p>
            <button
              v-if="activeStartTime !== null"
              class="btn btn--primary"
              type="button"
              @click="playAt(activeStartTime)"
            >
              <Icon name="refresh" :size="16" />
              <span>重新播放</span>
            </button>
          </div>

          <div v-if="view === 'playing' && buffering" class="stage__buffering">
            <span class="spinner" />
          </div>

          <div v-if="view === 'playing' || view === 'paused'" class="hud">
            <span class="hud__tag">回放 {{ speed }}x</span>
            <span class="hud__meta">
              {{ playheadSec ? formatDateTime(playheadSec) : "" }}
              <template v-if="resolution"> · {{ resolution }}</template>
            </span>
            <span class="hud__spacer" />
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

        <!-- 24h interactive timeline -->
        <div v-if="indexState === 'ready' && selectedDate" class="timeline">
          <div class="timeline__head">
            <span class="timeline__label">{{ selectedDate }} 全天录像时间轴（点击跳转）</span>
            <span v-if="playheadSec" class="timeline__now mono">{{ formatClockTime(playheadSec) }}</span>
          </div>
          <div class="timeline__track" role="slider" aria-label="录像时间轴" @click="onTimelineClick">
            <div
              v-for="bar in timelineBars"
              :key="bar.key"
              class="timeline__bar"
              :style="{ left: `${bar.leftPct}%`, width: `${bar.widthPct}%` }"
              :title="bar.label"
            />
            <div
              v-if="playheadPct !== null"
              class="timeline__cursor"
              :style="{ left: `${playheadPct}%` }"
            />
          </div>
          <div class="timeline__ticks mono">
            <span>00:00</span>
            <span>06:00</span>
            <span>12:00</span>
            <span>18:00</span>
            <span>24:00</span>
          </div>
        </div>
      </section>

      <!-- ---------- right sidebar: dates, save clip, segments ---------- -->
      <aside class="card panel">
        <div class="panel__head">
          <h2>SD 卡录像与保存</h2>
          <button
            class="btn btn--ghost btn--sm"
            type="button"
            :disabled="indexState === 'loading'"
            @click="loadRecords"
          >
            <Icon name="refresh" :size="14" :class="{ spin: indexState === 'loading' }" />
            <span>刷新索引</span>
          </button>
        </div>

        <div v-if="indexState === 'loading'" class="panel__state">
          <span class="spinner" />
          <p>正在从摄像头下载录像目录（record.db）…</p>
        </div>

        <div v-else-if="indexState === 'unsupported'" class="panel__state">
          <Icon name="video-off" :size="28" />
          <p>旧版 TUTK 协议设备暂不支持网页回放。</p>
        </div>

        <div v-else-if="indexState === 'error'" class="panel__state panel__state--error">
          <Icon name="warning" :size="28" />
          <p>{{ indexError || "无法读取录像索引" }}</p>
          <button class="btn btn--primary btn--sm" type="button" @click="loadRecords">重试</button>
        </div>

        <div v-else-if="indexState === 'empty'" class="panel__state">
          <Icon name="calendar" :size="28" />
          <p>摄像头 SD 卡暂无可回放录像。</p>
        </div>

        <template v-else>
          <!-- Date pills -->
          <section class="ctl">
            <h3 class="ctl__title"><Icon name="calendar" :size="16" />录像日期（共 {{ dates.length }} 天）</h3>
            <div class="date-pills">
              <button
                v-for="d in dates"
                :key="d"
                type="button"
                class="date-pill"
                :class="{ 'is-active': selectedDate === d }"
                @click="selectedDate = d"
              >
                {{ d }}
              </button>
            </div>
          </section>

          <!-- Video save box -->
          <section class="ctl save-box">
            <h3 class="ctl__title"><Icon name="download" :size="16" />保存回放视频（.flv）</h3>
            <div class="save-box__row">
              <span class="save-box__label">起始时间</span>
              <span class="mono save-box__time">
                {{ saveStartTime ? formatDateTime(saveStartTime) : "未选择" }}
              </span>
              <button
                v-if="playheadSec !== null"
                class="btn btn--ghost btn--xs"
                type="button"
                @click="syncSaveToPlayhead"
              >
                用当前进度
              </button>
            </div>
            <div class="save-box__row">
              <span class="save-box__label">保存时长</span>
              <SegmentedControl
                v-model="saveDurationSec"
                :options="DURATION_OPTIONS"
                size="sm"
                aria-label="保存时长"
              />
            </div>
            <div class="save-box__actions">
              <button
                class="btn btn--primary"
                type="button"
                :disabled="saving || webdavSaving || (!saveStartTime && daySegments.length === 0)"
                @click="saveCurrentSelection"
              >
                <Icon name="download" :size="16" />
                <span>{{ saving ? "正在准备…" : "下载到本地" }}</span>
              </button>
              <button
                class="btn btn--ghost"
                type="button"
                :disabled="webdavSaving || saving || (!saveStartTime && daySegments.length === 0)"
                @click="saveCurrentToWebdav"
              >
                <Icon name="cloud" :size="16" />
                <span>{{ webdavSaving ? "正在上传…" : "保存到 WebDAV" }}</span>
              </button>
            </div>

            <div class="webdav-cfg">
              <button
                class="webdav-cfg__toggle"
                type="button"
                @click="webdavSettingsOpen = !webdavSettingsOpen"
              >
                <span>{{ webdavSettingsOpen ? "收起 WebDAV 设置" : "配置 WebDAV 服务器" }}</span>
                <span v-if="webdavUseServer && webdavServerConfigured" class="badge badge--sm badge--success">已用网关预设</span>
                <span v-else-if="webdavUrl.trim()" class="badge badge--sm badge--accent">已配置</span>
              </button>

              <div v-if="webdavSettingsOpen" class="webdav-cfg__form">
                <label v-if="webdavServerConfigured" class="webdav-cfg__check">
                  <input v-model="webdavUseServer" type="checkbox" />
                  <span>使用网关环境变量预设的 WebDAV</span>
                </label>
                <template v-if="!webdavUseServer || !webdavServerConfigured">
                  <input
                    v-model="webdavUrl"
                    class="webdav-cfg__input"
                    type="url"
                    placeholder="WebDAV 地址（如 http://192.168.1.10:5244/dav）"
                  />
                  <div class="webdav-cfg__grid">
                    <input v-model="webdavUser" class="webdav-cfg__input" type="text" placeholder="用户名" />
                    <input v-model="webdavPass" class="webdav-cfg__input" type="password" placeholder="密码" />
                  </div>
                </template>
                <input
                  v-model="webdavBasePath"
                  class="webdav-cfg__input"
                  type="text"
                  placeholder="保存子目录（默认 /hmbb-playback）"
                />
                <div class="webdav-cfg__foot">
                  <label class="webdav-cfg__check">
                    <input v-model="webdavRemember" type="checkbox" />
                    <span>记住配置</span>
                  </label>
                  <button
                    class="btn btn--ghost btn--xs"
                    type="button"
                    :disabled="webdavTesting"
                    @click="runWebdavTest"
                  >
                    {{ webdavTesting ? "测试中…" : "测试连接" }}
                  </button>
                </div>
              </div>

              <p v-if="webdavLastSaved" class="webdav-cfg__saved mono">
                已保存：{{ webdavLastSaved }}
              </p>
            </div>

            <p class="save-box__hint">
              按 FLV 帧边界无损直出保存（无需转码），可用 VLC / PotPlayer / IINA 直接播放。
            </p>
          </section>

          <!-- Segments list -->
          <section class="ctl">
            <h3 class="ctl__title">
              <Icon name="history" :size="16" />当日录像片段（{{ daySegments.length }} 段）
            </h3>
            <div class="seg-list">
              <div
                v-for="seg in daySegments"
                :key="seg.startTime"
                class="seg-item"
                :class="{
                  'is-active':
                    playheadSec !== null && playheadSec >= seg.startTime && playheadSec <= seg.endTime,
                }"
              >
                <button class="seg-item__play" type="button" @click="playAt(seg.startTime)">
                  <span class="seg-item__time mono">
                    {{ formatClockTime(seg.startTime) }} – {{ formatClockTime(seg.endTime) }}
                  </span>
                  <span class="seg-item__dur">{{ formatDuration(seg.endTime - seg.startTime) }}</span>
                </button>
                <button
                  class="icon-btn icon-btn--xs"
                  type="button"
                  title="下载该片段到本地"
                  aria-label="下载该片段到本地"
                  :disabled="saving || webdavSaving"
                  @click="saveSegment(seg)"
                >
                  <Icon name="download" :size="15" />
                </button>
                <button
                  class="icon-btn icon-btn--xs"
                  type="button"
                  title="保存该片段到 WebDAV"
                  aria-label="保存该片段到 WebDAV"
                  :disabled="webdavSaving || saving"
                  @click="saveSegmentToWebdav(seg)"
                >
                  <Icon name="cloud" :size="15" />
                </button>
              </div>
            </div>
          </section>

          <!-- Events list -->
          <section v-if="dayEvents.length > 0" class="ctl">
            <h3 class="ctl__title"><Icon name="info" :size="16" />当日侦测事件（{{ dayEvents.length }} 条）</h3>
            <div class="seg-list seg-list--compact">
              <button
                v-for="(ev, idx) in dayEvents"
                :key="`${ev.timestamp}-${idx}`"
                class="seg-item seg-item--event"
                type="button"
                @click="playAt(ev.timestamp)"
              >
                <span class="mono">{{ formatClockTime(ev.timestamp) }}</span>
                <span class="seg-item__ev">{{ ev.details || ev.eventType || "事件" }}</span>
              </button>
            </div>
          </section>
        </template>
      </aside>
    </main>
  </div>
</template>

<style scoped>
.pb {
  min-height: 100dvh;
}

.pb__title {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.pb__name {
  font-size: 18px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pb__layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 400px;
  gap: 20px;
  align-items: start;
  width: min(100%, 1440px);
  margin: 0 auto;
  padding: 20px 24px 48px;
}

.stage {
  display: grid;
  gap: 14px;
  padding: 14px;
}

.stage__frame {
  position: relative;
  aspect-ratio: 16 / 9;
  border-radius: 12px;
  overflow: hidden;
  background: #000;
}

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
  background: rgba(0, 0, 0, 0.25);
  pointer-events: none;
}

.stage__mock {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: linear-gradient(135deg, #102030, #162433);
  pointer-events: none;
}

.stage__mock-label {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--text-2);
  font-size: 14px;
}

.hud {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 28px 14px 12px;
  background: linear-gradient(to top, rgba(0, 0, 0, 0.78), rgba(0, 0, 0, 0));
  color: #fff;
}

.hud__tag {
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(56, 189, 248, 0.25);
  border: 1px solid rgba(56, 189, 248, 0.5);
  font-size: 12px;
  font-weight: 600;
}

.hud__meta {
  font-size: 12px;
  color: rgba(255, 255, 255, 0.86);
}

.hud__spacer {
  flex: 1;
}

.hud__btn {
  display: inline-grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(15, 23, 34, 0.65);
  color: #fff;
  cursor: pointer;
}

.hud__btn:hover {
  background: rgba(56, 189, 248, 0.28);
}

/* ---------- 24h timeline ---------- */
.timeline {
  display: grid;
  gap: 8px;
}

.timeline__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-3);
}

.timeline__now {
  color: var(--accent);
  font-weight: 600;
}

.timeline__track {
  position: relative;
  height: 28px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid var(--border);
  overflow: hidden;
  cursor: pointer;
}

.timeline__bar {
  position: absolute;
  top: 4px;
  bottom: 4px;
  border-radius: 3px;
  background: rgba(56, 189, 248, 0.72);
}

.timeline__cursor {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: #f43f5e;
  pointer-events: none;
}

.timeline__ticks {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-3);
}

/* ---------- sidebar ---------- */
.panel {
  display: grid;
  gap: 16px;
  padding: 18px;
}

.panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.panel__head h2 {
  font-size: 16px;
  font-weight: 600;
}

.panel__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 28px 12px;
  text-align: center;
  color: var(--text-2);
  font-size: 13px;
}

.panel__state--error > .icon {
  color: var(--danger);
}

.ctl {
  display: grid;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}

.ctl__title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-2);
}

.date-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 110px;
  overflow-y: auto;
}

.date-pill {
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.03);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}

.date-pill.is-active {
  background: rgba(56, 189, 248, 0.2);
  border-color: var(--accent);
  color: var(--text);
  font-weight: 600;
}

.save-box {
  background: rgba(56, 189, 248, 0.05);
  border: 1px solid rgba(56, 189, 248, 0.18);
  border-radius: 10px;
  padding: 12px;
}

.save-box__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}

.save-box__label {
  color: var(--text-3);
  flex-shrink: 0;
}

.save-box__time {
  color: var(--text);
  font-size: 12px;
}

.save-box__hint {
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.5;
}

.save-box__actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.webdav-cfg {
  display: grid;
  gap: 8px;
}

.webdav-cfg__toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 4px 2px;
  background: none;
  border: none;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}

.webdav-cfg__toggle:hover {
  color: var(--text);
}

.webdav-cfg__form {
  display: grid;
  gap: 8px;
  padding-top: 4px;
}

.webdav-cfg__grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.webdav-cfg__input {
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: rgba(10, 14, 19, 0.7);
  color: var(--text);
  font-size: 12px;
}

.webdav-cfg__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.webdav-cfg__check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-2);
  cursor: pointer;
}

.webdav-cfg__saved {
  font-size: 11px;
  color: var(--success, #34d399);
  word-break: break-all;
}

.seg-list {
  display: grid;
  gap: 6px;
  max-height: 260px;
  overflow-y: auto;
}

.seg-list--compact {
  max-height: 160px;
}

.seg-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.02);
  color: var(--text);
}

.seg-item.is-active {
  border-color: var(--accent);
  background: rgba(56, 189, 248, 0.12);
}

.seg-item__play {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: none;
  border: none;
  color: inherit;
  cursor: pointer;
  padding: 2px 0;
  text-align: left;
}

.seg-item__time {
  font-size: 13px;
}

.seg-item__dur {
  font-size: 12px;
  color: var(--text-3);
}

.seg-item--event {
  cursor: pointer;
  font-size: 12px;
}

.seg-item__ev {
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.btn--xs {
  padding: 3px 8px;
  font-size: 11px;
}

@media (max-width: 1080px) {
  .pb__layout {
    grid-template-columns: 1fr;
  }
}
</style>
