<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import mpegts from "mpegts.js";
import {
  ApiError,
  checkCloudMedia,
  describeError,
  getCloudEvents,
  getCloudMediaUrl,
  getCloudMoments,
  getPlaybackRecords,
  getPlaybackStream,
  getSambaStatus,
  getWebdavStatus,
  IS_MOCK,
  saveCloudToSamba,
  saveCloudToWebdav,
  savePlaybackToSamba,
  savePlaybackToWebdav,
  sendCommand,
  testSamba,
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
  type CloudEventItem,
  type CloudMomentItem,
  type CloudSaveResponse,
  type PlaybackEvent,
  type PlaybackSegment,
  type PlaybackSpeed,
  type SambaConfigInput,
  type SegmentOption,
  type WebdavConfigInput,
} from "../types";
import {
  isEventActiveAt,
  resolveBabyStatus,
  segmentHasEvents,
  type BabyStatusMeta,
} from "../utils/babyStatus";
import { buildBatchChunkPlan, MAX_SAVE_CLIP_SEC, MIN_SAVE_CLIP_SEC } from "../utils/batchSave";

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

type EventFilter = "all" | "alerts" | "sleep";
const eventFilter = ref<EventFilter>("all");
const onlyEventSegments = ref(false);

const EVENT_FILTER_OPTIONS: ReadonlyArray<SegmentOption<EventFilter>> = [
  { value: "all", label: "全部" },
  { value: "alerts", label: "告警" },
  { value: "sleep", label: "睡眠" },
];

const filteredDayEvents = computed(() => {
  return dayEvents.value.filter(ev => {
    const meta = resolveBabyStatus(ev);
    if (eventFilter.value === "alerts") return meta.isAlert;
    if (eventFilter.value === "sleep") return meta.tone === "sleep" || meta.tone === "info";
    return true;
  });
});

const visibleDaySegments = computed(() => {
  if (!onlyEventSegments.value) return daySegments.value;
  return daySegments.value.filter(seg => segmentHasEvents(seg, dayEvents.value));
});

interface TimelineEventMarker {
  key: string;
  leftPct: number;
  timestamp: number;
  meta: BabyStatusMeta;
  title: string;
}

const timelineEvents = computed<TimelineEventMarker[]>(() => {
  const bounds = dayBounds.value;
  if (!bounds) return [];
  return filteredDayEvents.value.map((ev, idx) => {
    const meta = resolveBabyStatus(ev);
    const leftPct = Math.min(99.5, Math.max(0, ((ev.timestamp - bounds.start) / 86400) * 100));
    const detail = ev.details?.trim() ? ` · ${ev.details.trim()}` : "";
    return {
      key: `${ev.timestamp}-${idx}`,
      leftPct,
      timestamp: ev.timestamp,
      meta,
      title: `${formatClockTime(ev.timestamp)} ${meta.label}${detail}`,
    };
  });
});

const activeBabyEvents = computed(() => {
  const head = playheadSec.value;
  if (head === null || view.value !== "playing") return [];
  const seen = new Set<string>();
  const out: Array<{ key: string; meta: BabyStatusMeta; details: string }> = [];
  for (const ev of dayEvents.value) {
    if (!isEventActiveAt(ev, head)) continue;
    const meta = resolveBabyStatus(ev);
    if (seen.has(meta.label)) continue;
    seen.add(meta.label);
    out.push({
      key: `${ev.timestamp}-${meta.label}`,
      meta,
      details: ev.details?.trim() || "",
    });
    if (out.length >= 3) break;
  }
  return out;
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
const saveDurationSec = ref<number>(300);
const customMinutes = ref<string>("5");
const saving = ref(false);

const DURATION_OPTIONS: ReadonlyArray<SegmentOption<number>> = [
  { value: 60, label: "1分" },
  { value: 300, label: "5分" },
  { value: 900, label: "15分" },
  { value: 1800, label: "30分" },
  { value: 3600, label: "1小时" },
  { value: 7200, label: "2小时" },
];

watch(saveDurationSec, val => {
  customMinutes.value = String(Math.max(1, Math.round(val / 60)));
});

function applyCustomMinutes(): void {
  const mins = Number(customMinutes.value);
  if (!Number.isFinite(mins) || mins < 1) {
    customMinutes.value = "1";
    saveDurationSec.value = 60;
    return;
  }
  const clampedMins = Math.min(120, Math.round(mins));
  customMinutes.value = String(clampedMins);
  saveDurationSec.value = clampedMins * 60;
}

function syncSaveToPlayhead(): void {
  if (playheadSec.value !== null) {
    saveStartTime.value = playheadSec.value;
    toast.info(`保存起点已同步为 ${formatDateTime(playheadSec.value)}`);
  }
}

async function downloadClip(startSec: number, durationSec: number): Promise<void> {
  if (saving.value) return;
  const clampedDuration = Math.min(MAX_SAVE_CLIP_SEC, Math.max(MIN_SAVE_CLIP_SEC, Math.round(durationSec)));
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
  const duration = Math.min(MAX_SAVE_CLIP_SEC, Math.max(MIN_SAVE_CLIP_SEC, seg.endTime - seg.startTime));
  void downloadClip(seg.startTime, duration);
}

/* ------------------------------------------------------------------ */
/* Serial batch save queue                                              */
/* ------------------------------------------------------------------ */

const selectedSegmentStarts = ref<number[]>([]);
const batchChunkSec = ref<number>(1800);
const batchActive = ref(false);
const batchMode = ref<"webdav" | "samba" | "local">("webdav");
const batchTotal = ref(0);
const batchDone = ref(0);
const batchFailed = ref(0);
const batchCurrentLabel = ref("");
let batchRunSeq = 0;
let batchAbort: AbortController | null = null;

const BATCH_CHUNK_OPTIONS: ReadonlyArray<SegmentOption<number>> = [
  { value: 900, label: "15分/段" },
  { value: 1800, label: "30分/段" },
  { value: 3600, label: "1小时/段" },
  { value: 7200, label: "2小时/段" },
];

const selectedSegments = computed(() => {
  const set = new Set(selectedSegmentStarts.value);
  return daySegments.value.filter(seg => set.has(seg.startTime));
});

function isSegmentSelected(startTime: number): boolean {
  return selectedSegmentStarts.value.includes(startTime);
}

function toggleSegmentSelect(startTime: number): void {
  if (isSegmentSelected(startTime)) {
    selectedSegmentStarts.value = selectedSegmentStarts.value.filter(s => s !== startTime);
  } else {
    selectedSegmentStarts.value = [...selectedSegmentStarts.value, startTime];
  }
}

function selectAllVisibleSegments(): void {
  selectedSegmentStarts.value = visibleDaySegments.value.map(s => s.startTime);
}

function selectEventSegments(): void {
  selectedSegmentStarts.value = daySegments.value
    .filter(seg => segmentHasEvents(seg, dayEvents.value))
    .map(seg => seg.startTime);
}

function clearSegmentSelection(): void {
  selectedSegmentStarts.value = [];
}

function cancelBatchSave(): void {
  batchRunSeq++;
  batchAbort?.abort();
  batchAbort = null;
  if (batchActive.value) {
    batchActive.value = false;
    toast.info("已取消批量保存队列");
  }
}

async function fetchAndSaveLocalChunk(
  deviceId: string,
  startTime: number,
  durationSec: number,
  signal: AbortSignal,
): Promise<void> {
  const res = await getPlaybackStream(deviceId, startTime);
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (IS_MOCK) return;
  const url = `${res.downloadUrl}&duration=${encodeURIComponent(String(durationSec))}`;
  const resp = await fetch(url, { signal });
  if (!resp.ok) {
    throw new Error(`下载失败（HTTP ${resp.status}）`);
  }
  const blob = await resp.blob();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = `hmbb-playback-${Math.floor(startTime)}-${durationSec}s.flv`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

async function startBatchSave(mode: "webdav" | "samba" | "local"): Promise<void> {
  if (batchActive.value || saving.value || webdavSaving.value || sambaSaving.value) return;
  if (selectedSegments.value.length === 0) {
    toast.warning("请先勾选至少一个录像片段");
    return;
  }
  if (mode === "webdav" && !webdavUseServer.value && !webdavUrl.value.trim()) {
    webdavSettingsOpen.value = true;
    toast.warning("请先填写 WebDAV 服务器地址");
    return;
  }
  if (mode === "samba" && !sambaUseServer.value && !sambaShare.value.trim()) {
    sambaSettingsOpen.value = true;
    toast.warning("请先填写 Samba 共享路径");
    return;
  }

  const plan = buildBatchChunkPlan(selectedSegments.value, batchChunkSec.value);
  if (plan.skippedShortSegments.length > 0) {
    toast.info(`已跳过 ${plan.skippedShortSegments.length} 个不足 10 秒的短片段`);
  }
  if (plan.tasks.length === 0) {
    toast.warning("没有满足最低 10 秒要求的可保存片段");
    return;
  }

  const runSeq = ++batchRunSeq;
  const targetDeviceId = props.deviceId;
  const webdavSnapshot = mode === "webdav" ? buildWebdavPayload() : null;
  const sambaSnapshot = mode === "samba" ? buildSambaPayload() : null;
  const controller = new AbortController();
  batchAbort = controller;
  batchActive.value = true;
  batchMode.value = mode;
  batchTotal.value = plan.tasks.length;
  batchDone.value = 0;
  batchFailed.value = 0;
  batchCurrentLabel.value = "";

  const failedSegmentStarts = new Set<number>();

  for (const task of plan.tasks) {
    if (runSeq !== batchRunSeq || controller.signal.aborted) break;
    batchCurrentLabel.value = `${formatClockTime(task.startTime)} (${formatDuration(task.durationSec)})`;
    try {
      if (mode === "webdav") {
        await savePlaybackToWebdav(
          targetDeviceId,
          task.startTime,
          task.durationSec,
          webdavSnapshot!,
        );
      } else if (mode === "samba") {
        await savePlaybackToSamba(
          targetDeviceId,
          task.startTime,
          task.durationSec,
          sambaSnapshot!,
        );
      } else {
        await fetchAndSaveLocalChunk(
          targetDeviceId,
          task.startTime,
          task.durationSec,
          controller.signal,
        );
      }
      if (runSeq !== batchRunSeq) return;
      batchDone.value += 1;
    } catch (err) {
      if (runSeq !== batchRunSeq) return;
      if (err instanceof DOMException && err.name === "AbortError") break;
      batchFailed.value += 1;
      failedSegmentStarts.add(task.segmentStart);
      toast.error(
        `${formatClockTime(task.startTime)} 保存失败：${err instanceof ApiError ? err.message : describeError(err)}`,
      );
    }
  }

  if (runSeq !== batchRunSeq) return;
  batchActive.value = false;
  batchAbort = null;
  batchCurrentLabel.value = "";

  // Keep only failed segments selected so the user can retry them cleanly without re-uploading succeeded ones.
  selectedSegmentStarts.value = [...failedSegmentStarts];
  if (batchFailed.value === 0) {
    toast.success(`批量保存完成，共 ${batchDone.value} 个片段`);
  } else {
    toast.warning(`批量保存结束：成功 ${batchDone.value} 个，失败 ${batchFailed.value} 个（已保留失败项勾选）`);
  }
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
  const clampedDuration = Math.min(MAX_SAVE_CLIP_SEC, Math.max(MIN_SAVE_CLIP_SEC, Math.round(durationSec)));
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
  const duration = Math.min(MAX_SAVE_CLIP_SEC, Math.max(MIN_SAVE_CLIP_SEC, seg.endTime - seg.startTime));
  void saveToWebdav(seg.startTime, duration);
}

/* ------------------------------------------------------------------ */
/* Samba saving & configuration (passwords stay in memory only)         */
/* ------------------------------------------------------------------ */

const SAMBA_STORAGE_KEY = "hmbb:samba";

interface SavedSambaPrefs {
  share: string;
  username: string;
  domain: string;
  basePath: string;
  remember: boolean;
  useServerConfig: boolean;
}

function loadSambaPrefs(): SavedSambaPrefs {
  try {
    const raw = window.localStorage.getItem(SAMBA_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SavedSambaPrefs>;
      return {
        share: typeof parsed.share === "string" ? parsed.share : "",
        username: typeof parsed.username === "string" ? parsed.username : "",
        domain: typeof parsed.domain === "string" ? parsed.domain : "",
        basePath: typeof parsed.basePath === "string" && parsed.basePath ? parsed.basePath : "/hmbb-playback",
        remember: parsed.remember !== false,
        useServerConfig: Boolean(parsed.useServerConfig),
      };
    }
  } catch {
    // ignore
  }
  return {
    share: "",
    username: "",
    domain: "",
    basePath: "/hmbb-playback",
    remember: true,
    useServerConfig: false,
  };
}

const initialSamba = loadSambaPrefs();
const sambaShare = ref(initialSamba.share);
const sambaUser = ref(initialSamba.username);
const sambaPass = ref("");
const sambaDomain = ref(initialSamba.domain);
const sambaBasePath = ref(initialSamba.basePath);
const sambaRemember = ref(initialSamba.remember);
const sambaUseServer = ref(initialSamba.useServerConfig);
const sambaServerConfigured = ref(false);
const sambaSettingsOpen = ref(false);
const sambaTesting = ref(false);
const sambaSaving = ref(false);
const sambaLastSaved = ref("");

function persistSambaPrefs(): void {
  try {
    if (!sambaRemember.value) {
      window.localStorage.removeItem(SAMBA_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(
      SAMBA_STORAGE_KEY,
      JSON.stringify({
        share: sambaShare.value.trim(),
        username: sambaUser.value.trim(),
        domain: sambaDomain.value.trim(),
        basePath: sambaBasePath.value.trim() || "/hmbb-playback",
        remember: true,
        useServerConfig: sambaUseServer.value,
      }),
    );
  } catch {
    // ignore
  }
}

watch([sambaShare, sambaUser, sambaDomain, sambaBasePath, sambaRemember, sambaUseServer], persistSambaPrefs);

function buildSambaPayload() {
  if (sambaUseServer.value && sambaServerConfigured.value) {
    return {
      useServerConfig: true,
      basePath: sambaBasePath.value.trim() || "/hmbb-playback",
    };
  }
  return {
    share: sambaShare.value.trim(),
    username: sambaUser.value.trim(),
    password: sambaPass.value,
    domain: sambaDomain.value.trim(),
    basePath: sambaBasePath.value.trim() || "/hmbb-playback",
    useServerConfig: false,
  };
}

async function initSambaStatus(): Promise<void> {
  try {
    const status = await getSambaStatus();
    sambaServerConfigured.value = status.serverConfigured;
    if (status.serverConfigured && !sambaShare.value.trim()) {
      sambaUseServer.value = true;
    }
  } catch {
    // non-fatal
  }
}

async function runSambaTest(): Promise<void> {
  if (sambaTesting.value) return;
  sambaTesting.value = true;
  try {
    const res = await testSamba(buildSambaPayload());
    toast.success(res.message || "Samba 连接成功");
  } catch (err) {
    if (err instanceof ApiError && (err.status === 400 || err.status === 401 || err.status === 403)) {
      sambaSettingsOpen.value = true;
    }
    toast.error(err instanceof ApiError ? err.message : describeError(err));
  } finally {
    sambaTesting.value = false;
  }
}

async function saveToSamba(startSec: number, durationSec: number): Promise<void> {
  if (sambaSaving.value) return;
  if (!sambaUseServer.value && !sambaShare.value.trim()) {
    sambaSettingsOpen.value = true;
    toast.warning("请先填写 Samba 共享路径");
    return;
  }
  const clampedDuration = Math.min(MAX_SAVE_CLIP_SEC, Math.max(MIN_SAVE_CLIP_SEC, Math.round(durationSec)));
  sambaSaving.value = true;
  sambaLastSaved.value = "";
  try {
    const res = await savePlaybackToSamba(props.deviceId, startSec, clampedDuration, buildSambaPayload());
    const sizeMb = (res.bytes / (1024 * 1024)).toFixed(2);
    sambaLastSaved.value = `${res.remotePath} (${sizeMb} MB)`;
    toast.success(`已保存到 Samba：${res.remotePath}`);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 400 || err.status === 401 || err.status === 403)) {
      sambaSettingsOpen.value = true;
    }
    toast.error(err instanceof ApiError ? err.message : describeError(err));
  } finally {
    sambaSaving.value = false;
  }
}

function saveCurrentToSamba(): void {
  const start = saveStartTime.value ?? playheadSec.value ?? daySegments.value[0]?.startTime;
  if (!start) {
    toast.warning("请先选择一个有录像的时间点");
    return;
  }
  void saveToSamba(start, saveDurationSec.value);
}

function saveSegmentToSamba(seg: PlaybackSegment): void {
  const duration = Math.min(MAX_SAVE_CLIP_SEC, Math.max(MIN_SAVE_CLIP_SEC, seg.endTime - seg.startTime));
  void saveToSamba(seg.startTime, duration);
}

/* ------------------------------------------------------------------ */
/* Page mode: SD-card playback vs. cloud records                        */
/* ------------------------------------------------------------------ */

type PageMode = "sd" | "cloud";

const PAGE_MODE_OPTIONS: ReadonlyArray<SegmentOption<PageMode>> = [
  { value: "sd", label: "SD 卡录像", icon: "history" },
  { value: "cloud", label: "云端记录 / 抓拍与视频", icon: "cloud" },
];

const pageMode = ref<PageMode>("sd");

/* ------------------------------------------------------------------ */
/* Cloud records & auto-generated moments                               */
/* ------------------------------------------------------------------ */

type CloudTab = "moments" | "events";
type CloudState = "idle" | "loading" | "ready" | "empty" | "error";
type CloudSaveTarget = "local" | "webdav" | "samba";
type CloudItem = CloudEventItem | CloudMomentItem;

const CLOUD_TAB_OPTIONS: ReadonlyArray<SegmentOption<CloudTab>> = [
  { value: "moments", label: "精彩抓拍与视频" },
  { value: "events", label: "云端事件" },
];
const CLOUD_PAGE_SIZE = 24;
/** Spacing between batch-triggered browser downloads so each anchor click registers separately. */
const CLOUD_LOCAL_DOWNLOAD_SPACING_MS = 350;

const cloudTab = ref<CloudTab>("moments");
/** `YYYY-MM-DD` from the date picker; empty = all dates (newest first). */
const cloudFindDate = ref("");
const cloudState = ref<CloudState>("idle");
const cloudError = ref("");
const cloudItems = ref<CloudItem[]>([]);
const cloudTotal = ref(0);
const cloudPageNum = ref(1);
const cloudHasMore = ref(false);
const cloudLoadingMore = ref(false);

const cloudSelectedIds = ref<string[]>([]);
const cloudPreviewId = ref<string | null>(null);
const cloudPreviewLoading = ref(false);
const cloudPreviewError = ref<"" | "expired" | "failed">("");
const cloudBrokenThumbs = ref<Record<string, boolean>>({});

const cloudSavingId = ref<string | null>(null);
const cloudSavingTarget = ref<CloudSaveTarget | null>(null);

const cloudBatchActive = ref(false);
const cloudBatchTarget = ref<CloudSaveTarget>("webdav");
const cloudBatchTotal = ref(0);
const cloudBatchDone = ref(0);
const cloudBatchFailed = ref(0);
const cloudBatchCurrentLabel = ref("");

/** Monotonic tokens: any list / preview / batch started under an older token is discarded. */
let cloudRequestSeq = 0;
let cloudPreviewSeq = 0;
let cloudBatchRunSeq = 0;

const cloudBusy = computed(() => cloudSavingId.value !== null || cloudBatchActive.value);

const cloudSelectedItems = computed<CloudItem[]>(() => {
  const selected = new Set(cloudSelectedIds.value);
  return cloudItems.value.filter(item => selected.has(item.id));
});

const cloudPreviewItem = computed<CloudItem | null>(
  () => cloudItems.value.find(item => item.id === cloudPreviewId.value) ?? null,
);
const cloudPreviewUrl = computed(() =>
  cloudPreviewItem.value ? getCloudMediaUrl(props.deviceId, cloudPreviewItem.value.mediaId) : "",
);
const cloudPreviewIsVideo = computed(() => cloudPreviewItem.value?.kind === "video");

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

function formatLocalDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Cloud timestamps arrive as opaque strings (ISO, `YYYY-MM-DD HH:mm:ss` or epoch); format what we can. */
function formatCloudTime(value: string): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  if (/^\d{10,13}$/.test(raw)) {
    const n = Number(raw);
    const d = new Date(raw.length === 10 ? n * 1000 : n);
    if (!Number.isNaN(d.getTime())) return formatLocalDateTime(d);
  }
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) return formatLocalDateTime(new Date(parsed));
  return raw.replace("T", " ").slice(0, 16);
}

/** Baby-status label for cloud events; kind label for auto-generated moments. */
function cloudItemTitle(item: CloudItem): string {
  if ("eventType" in item) {
    return resolveBabyStatus({ eventType: item.eventType, details: "" }).label;
  }
  return item.kind === "video" ? "精彩视频" : "精彩抓拍";
}

function cloudItemTone(item: CloudItem): string {
  if ("eventType" in item) {
    return resolveBabyStatus({ eventType: item.eventType, details: "" }).tone;
  }
  return "info";
}

function cloudItemFilename(item: CloudItem): string {
  return item.filename?.trim() || `hmbb-cloud-${item.mediaId}`;
}

/** Video moments carry a dedicated thumbnail handle; everything else previews the media itself. */
function cloudShowThumb(item: CloudItem): boolean {
  return item.kind === "image" || ("thumbMediaId" in item && Boolean(item.thumbMediaId));
}

function cloudThumbUrl(item: CloudItem): string {
  const mediaId = ("thumbMediaId" in item && item.thumbMediaId) || item.mediaId;
  return getCloudMediaUrl(props.deviceId, mediaId);
}

function isMediaExpiredError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.reason === "media_expired";
}

function markCloudThumbBroken(id: string): void {
  if (cloudBrokenThumbs.value[id]) return;
  cloudBrokenThumbs.value = { ...cloudBrokenThumbs.value, [id]: true };
}

/* ---------- list loading (stale-response guarded) ---------- */

function resetCloudSelection(): void {
  cloudPreviewSeq++;
  cloudSelectedIds.value = [];
  cloudPreviewId.value = null;
  cloudPreviewLoading.value = false;
  cloudPreviewError.value = "";
}

async function loadCloudList(reset = true): Promise<void> {
  if (reset) {
    // A reset invalidates everything in flight and drops the selection/preview with it.
    cloudRequestSeq++;
    resetCloudSelection();
    cloudLoadingMore.value = false;
    cloudItems.value = [];
    cloudTotal.value = 0;
    cloudPageNum.value = 1;
    cloudHasMore.value = false;
    cloudState.value = "loading";
    cloudError.value = "";
  } else if (cloudLoadingMore.value || cloudState.value !== "ready" || !cloudHasMore.value) {
    return;
  } else {
    cloudLoadingMore.value = true;
  }

  // Snapshot every input: the response may only land if nothing changed while it was in flight.
  const seq = cloudRequestSeq;
  const deviceId = props.deviceId;
  const tab = cloudTab.value;
  const findDate = cloudFindDate.value.trim();
  const pageNum = reset ? 1 : cloudPageNum.value + 1;

  try {
    const res =
      tab === "moments"
        ? await getCloudMoments(deviceId, { pageNum, pageSize: CLOUD_PAGE_SIZE })
        : await getCloudEvents(deviceId, {
            pageNum,
            pageSize: CLOUD_PAGE_SIZE,
            ...(findDate ? { findDate } : {}),
          });
    if (seq !== cloudRequestSeq) return;

    const items = Array.isArray(res.items) ? res.items : [];
    cloudItems.value = reset ? items : [...cloudItems.value, ...items];
    cloudTotal.value = res.total;
    cloudPageNum.value = typeof res.pageNum === "number" ? res.pageNum : pageNum;
    cloudHasMore.value = res.hasMore;
    cloudState.value = cloudItems.value.length > 0 ? "ready" : "empty";
  } catch (err) {
    if (seq !== cloudRequestSeq) return;
    if (reset) {
      cloudState.value = "error";
      cloudError.value = err instanceof ApiError ? err.message : describeError(err);
    } else {
      toast.error(`加载更多失败：${err instanceof ApiError ? err.message : describeError(err)}`);
    }
  } finally {
    if (seq === cloudRequestSeq) cloudLoadingMore.value = false;
  }
}

/* ---------- multi-select ---------- */

function isCloudSelected(id: string): boolean {
  return cloudSelectedIds.value.includes(id);
}

function toggleCloudSelect(id: string): void {
  if (cloudBatchActive.value) return;
  cloudSelectedIds.value = isCloudSelected(id)
    ? cloudSelectedIds.value.filter(s => s !== id)
    : [...cloudSelectedIds.value, id];
}

function selectAllCloudItems(): void {
  if (cloudBatchActive.value) return;
  cloudSelectedIds.value = cloudItems.value.map(item => item.id);
}

function clearCloudSelection(): void {
  if (cloudBatchActive.value) return;
  cloudSelectedIds.value = [];
}

/* ---------- preview (authenticated via same-origin cookie) ---------- */

async function previewCloudItem(item: CloudItem): Promise<void> {
  const seq = ++cloudPreviewSeq;
  cloudPreviewId.value = item.id;
  cloudPreviewError.value = "";
  cloudPreviewLoading.value = true;
  try {
    // Probe first so a purged file shows the "expired / refresh" hint instead of a broken element.
    await checkCloudMedia(props.deviceId, item.mediaId);
  } catch (err) {
    if (seq !== cloudPreviewSeq) return;
    if (isMediaExpiredError(err)) {
      cloudPreviewError.value = "expired";
      markCloudThumbBroken(item.id);
      toast.warning("该云端文件已过期，请刷新列表获取最新记录");
    } else {
      cloudPreviewError.value = "failed";
      toast.error(err instanceof ApiError ? err.message : describeError(err));
    }
  } finally {
    if (seq === cloudPreviewSeq) cloudPreviewLoading.value = false;
  }
}

function onCloudPreviewMediaError(): void {
  // The probe passed but the element itself failed (network drop, decode error, …).
  cloudPreviewError.value = "failed";
}

function closeCloudPreview(): void {
  cloudPreviewSeq++;
  cloudPreviewId.value = null;
  cloudPreviewLoading.value = false;
  cloudPreviewError.value = "";
}

/* ---------- saving: single item + serial batch ---------- */

interface CloudSaveContext {
  deviceId: string;
  webdav: WebdavConfigInput | null;
  samba: SambaConfigInput | null;
}

function cloudSaveTargetLabel(target: CloudSaveTarget): string {
  return target === "webdav" ? "WebDAV" : target === "samba" ? "Samba" : "本地";
}

function triggerCloudDownload(item: CloudItem): void {
  if (IS_MOCK) return;
  const anchor = document.createElement("a");
  anchor.href = getCloudMediaUrl(props.deviceId, item.mediaId, true);
  anchor.download = cloudItemFilename(item);
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

/** Opens the matching config panel when there is nothing configured to save to yet. */
function ensureCloudSaveTarget(target: CloudSaveTarget): boolean {
  if (target === "webdav" && !webdavUseServer.value && !webdavUrl.value.trim()) {
    webdavSettingsOpen.value = true;
    toast.warning("请先填写 WebDAV 服务器地址");
    return false;
  }
  if (target === "samba" && !sambaUseServer.value && !sambaShare.value.trim()) {
    sambaSettingsOpen.value = true;
    toast.warning("请先填写 Samba 共享路径");
    return false;
  }
  return true;
}

function buildCloudSaveContext(target: CloudSaveTarget): CloudSaveContext {
  return {
    deviceId: props.deviceId,
    webdav: target === "webdav" ? buildWebdavPayload() : null,
    samba: target === "samba" ? buildSambaPayload() : null,
  };
}

async function runCloudSave(
  item: CloudItem,
  target: CloudSaveTarget,
  ctx: CloudSaveContext,
): Promise<CloudSaveResponse | null> {
  if (target === "webdav") return saveCloudToWebdav(ctx.deviceId, item.mediaId, ctx.webdav ?? undefined);
  if (target === "samba") return saveCloudToSamba(ctx.deviceId, item.mediaId, ctx.samba ?? undefined);
  triggerCloudDownload(item);
  return null;
}

function describeCloudSaveError(err: unknown, item: CloudItem): string {
  if (isMediaExpiredError(err)) return `${cloudItemFilename(item)} 已在云端过期，请刷新列表`;
  return `${cloudItemFilename(item)} 保存失败：${err instanceof ApiError ? err.message : describeError(err)}`;
}

function isCloudItemSaving(item: CloudItem, target: CloudSaveTarget): boolean {
  return cloudSavingId.value === item.id && cloudSavingTarget.value === target;
}

async function saveCloudItem(item: CloudItem, target: CloudSaveTarget): Promise<void> {
  if (cloudBusy.value) return;
  if (target === "local") {
    triggerCloudDownload(item);
    toast.success(IS_MOCK ? `演示模式：已触发下载 ${cloudItemFilename(item)}` : `开始下载 ${cloudItemFilename(item)}`);
    return;
  }
  if (!ensureCloudSaveTarget(target)) return;

  const ctx = buildCloudSaveContext(target);
  cloudSavingId.value = item.id;
  cloudSavingTarget.value = target;
  try {
    const res = await runCloudSave(item, target, ctx);
    if (!res) return;
    const sizeMb = (res.bytes / (1024 * 1024)).toFixed(2);
    if (target === "webdav") webdavLastSaved.value = `${res.remotePath} (${sizeMb} MB)`;
    else sambaLastSaved.value = `${res.remotePath} (${sizeMb} MB)`;
    toast.success(`已保存到 ${cloudSaveTargetLabel(target)}：${res.remotePath}`);
  } catch (err) {
    if (isMediaExpiredError(err)) {
      markCloudThumbBroken(item.id);
      toast.warning(describeCloudSaveError(err, item));
      return;
    }
    if (target === "samba" && err instanceof ApiError && (err.status === 400 || err.status === 401 || err.status === 403)) {
      sambaSettingsOpen.value = true;
    }
    toast.error(describeCloudSaveError(err, item));
  } finally {
    cloudSavingId.value = null;
    cloudSavingTarget.value = null;
  }
}

function cancelCloudBatchSave(): void {
  cloudBatchRunSeq++;
  if (cloudBatchActive.value) {
    cloudBatchActive.value = false;
    cloudBatchCurrentLabel.value = "";
    toast.info("已取消云端批量保存队列");
  }
}

/**
 * Saves the selected items one after another (one request at a time, config snapshot up front).
 * Succeeded items are unchecked when the run ends, so a retry only covers the failed ones.
 */
async function startCloudBatchSave(target: CloudSaveTarget): Promise<void> {
  if (cloudBusy.value) return;
  const targets = cloudSelectedItems.value;
  if (targets.length === 0) {
    toast.warning("请先勾选至少一个云端条目");
    return;
  }
  if (target !== "local" && !ensureCloudSaveTarget(target)) return;

  const runSeq = ++cloudBatchRunSeq;
  const ctx = buildCloudSaveContext(target);
  cloudBatchActive.value = true;
  cloudBatchTarget.value = target;
  cloudBatchTotal.value = targets.length;
  cloudBatchDone.value = 0;
  cloudBatchFailed.value = 0;
  cloudBatchCurrentLabel.value = "";

  const succeeded = new Set<string>();
  const failedIds: string[] = [];
  let expiredCount = 0;

  for (const [index, item] of targets.entries()) {
    if (runSeq !== cloudBatchRunSeq) break;
    cloudBatchCurrentLabel.value = cloudItemFilename(item);
    try {
      await runCloudSave(item, target, ctx);
      if (runSeq !== cloudBatchRunSeq) break;
      succeeded.add(item.id);
      cloudBatchDone.value += 1;
    } catch (err) {
      if (runSeq !== cloudBatchRunSeq) break;
      failedIds.push(item.id);
      cloudBatchFailed.value += 1;
      if (isMediaExpiredError(err)) {
        expiredCount += 1;
        markCloudThumbBroken(item.id);
      }
      toast.error(describeCloudSaveError(err, item));
    }
    if (target === "local" && index < targets.length - 1) {
      await sleep(CLOUD_LOCAL_DOWNLOAD_SPACING_MS);
    }
  }

  if (runSeq !== cloudBatchRunSeq) {
    // Cancelled: only drop what already succeeded; the rest stays selected for a later retry.
    cloudSelectedIds.value = cloudSelectedIds.value.filter(id => !succeeded.has(id));
    return;
  }

  cloudBatchActive.value = false;
  cloudBatchCurrentLabel.value = "";
  cloudSelectedIds.value = failedIds;
  if (target === "local") {
    toast.success(`已触发下载 (${cloudBatchDone.value})`);
  } else if (cloudBatchFailed.value === 0) {
    toast.success(`云端批量保存完成，共 ${cloudBatchDone.value} 个`);
  } else {
    toast.warning(
      `云端批量保存结束：成功 ${cloudBatchDone.value} 个，失败 ${cloudBatchFailed.value} 个（已保留失败项勾选）`,
    );
  }
  if (expiredCount > 0) {
    toast.warning(`${expiredCount} 个文件已在云端过期，请刷新列表`);
  }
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
    if (pageMode.value === "sd" && activeStartTime.value === null && daySegments.value.length > 0) {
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
    cancelBatchSave();
    selectedSegmentStarts.value = [];
    teardownPlayer();
    activeStartTime.value = null;
    saveStartTime.value = null;
    selectedDate.value = "";
    view.value = "idle";
    void loadRecords();

    // Cloud state belongs to the previous device: drop it and reload if the cloud view is showing.
    cloudBatchRunSeq++;
    cloudState.value = "idle";
    if (pageMode.value === "cloud") void loadCloudList(true);
  },
);

watch(selectedDate, () => {
  selectedSegmentStarts.value = [];
});

watch(pageMode, mode => {
  if (mode === "cloud") {
    // Stop the SD-card stream so cloud previews never compete with the relay for bandwidth.
    teardownPlayer();
    view.value = "idle";
    cancelBatchSave();
    if (cloudState.value === "idle") void loadCloudList(true);
  } else {
    cancelCloudBatchSave();
    closeCloudPreview();
  }
});

// Switching tab or date is a new query: selection/preview are cleared and any response that
// was still in flight for the previous query is discarded by `cloudRequestSeq`.
watch(cloudTab, () => {
  cloudState.value = "idle";
  if (pageMode.value === "cloud") void loadCloudList(true);
});

watch(cloudFindDate, () => {
  cloudState.value = "idle";
  if (pageMode.value === "cloud") void loadCloudList(true);
});

onMounted(() => {
  document.addEventListener("fullscreenchange", syncFullscreenState);
  document.addEventListener("webkitfullscreenchange", syncFullscreenState);
  void initWebdavStatus();
  void initSambaStatus();
  void loadRecords();
});

onBeforeUnmount(() => {
  loadSeq++;
  playSeq++;
  cancelBatchSave();
  cloudRequestSeq++;
  cloudPreviewSeq++;
  cloudBatchRunSeq++;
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
        <h1 class="pb__name">{{ deviceName }} · {{ pageMode === "sd" ? "录像回放" : "云端记录" }}</h1>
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

      <SegmentedControl v-model="pageMode" :options="PAGE_MODE_OPTIONS" aria-label="记录来源" />

      <SegmentedControl
        v-if="pageMode === 'sd'"
        v-model="speed"
        :options="SPEED_OPTIONS"
        :disabled="speedBusy || !canControl || activeStartTime === null"
        aria-label="回放倍速"
      />
    </header>

    <main class="pb__layout">
      <template v-if="pageMode === 'sd'">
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

          <div v-if="activeBabyEvents.length > 0" class="stage__status" aria-live="polite">
            <span
              v-for="item in activeBabyEvents"
              :key="item.key"
              class="status-pill"
              :class="`status-pill--${item.meta.tone}`"
            >
              <span class="status-pill__dot" :style="{ background: item.meta.color }" />
              <span>{{ item.meta.label }}</span>
              <span v-if="item.details" class="status-pill__detail">· {{ item.details }}</span>
            </span>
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
            <SegmentedControl
              v-if="dayEvents.length > 0"
              v-model="eventFilter"
              :options="EVENT_FILTER_OPTIONS"
              size="sm"
              aria-label="宝宝状态事件筛选"
            />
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
            <button
              v-for="ev in timelineEvents"
              :key="ev.key"
              type="button"
              class="timeline__event"
              :style="{ left: `${ev.leftPct}%`, background: ev.meta.color }"
              :title="ev.title"
              :aria-label="ev.title"
              @click.stop="playAt(ev.timestamp)"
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
            <div class="save-box__row save-box__row--col">
              <div class="save-box__row-head">
                <span class="save-box__label">保存时长（最长 2 小时）</span>
                <label class="custom-min">
                  <span>自定义</span>
                  <input
                    v-model="customMinutes"
                    class="custom-min__input mono"
                    type="number"
                    min="1"
                    max="120"
                    @change="applyCustomMinutes"
                  />
                  <span>分钟</span>
                </label>
              </div>
              <SegmentedControl
                v-model="saveDurationSec"
                :options="DURATION_OPTIONS"
                size="sm"
                aria-label="保存时长"
              />
            </div>
            <div class="save-box__actions save-box__actions--3">
              <button
                class="btn btn--primary"
                type="button"
                :disabled="saving || webdavSaving || sambaSaving || (!saveStartTime && daySegments.length === 0)"
                @click="saveCurrentSelection"
              >
                <Icon name="download" :size="15" />
                <span>{{ saving ? "准备中…" : "下载本地" }}</span>
              </button>
              <button
                class="btn btn--ghost"
                type="button"
                :disabled="webdavSaving || sambaSaving || saving || (!saveStartTime && daySegments.length === 0)"
                @click="saveCurrentToWebdav"
              >
                <Icon name="cloud" :size="15" />
                <span>{{ webdavSaving ? "上传中…" : "WebDAV" }}</span>
              </button>
              <button
                class="btn btn--ghost"
                type="button"
                :disabled="sambaSaving || webdavSaving || saving || (!saveStartTime && daySegments.length === 0)"
                @click="saveCurrentToSamba"
              >
                <Icon name="server" :size="15" />
                <span>{{ sambaSaving ? "上传中…" : "Samba" }}</span>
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
                WebDAV 已保存：{{ webdavLastSaved }}
              </p>
            </div>

            <div class="webdav-cfg">
              <button
                class="webdav-cfg__toggle"
                type="button"
                @click="sambaSettingsOpen = !sambaSettingsOpen"
              >
                <span>{{ sambaSettingsOpen ? "收起 Samba 设置" : "配置 Samba 共享" }}</span>
                <span v-if="sambaUseServer && sambaServerConfigured" class="badge badge--sm badge--success">已用网关预设</span>
                <span v-else-if="sambaShare.trim()" class="badge badge--sm badge--accent">已配置</span>
              </button>

              <div v-if="sambaSettingsOpen" class="webdav-cfg__form">
                <label v-if="sambaServerConfigured" class="webdav-cfg__check">
                  <input v-model="sambaUseServer" type="checkbox" />
                  <span>使用网关环境变量预设的 Samba</span>
                </label>
                <template v-if="!sambaUseServer || !sambaServerConfigured">
                  <input
                    v-model="sambaShare"
                    class="webdav-cfg__input"
                    type="text"
                    placeholder="共享路径（如 //192.168.1.10/baby 或 //192.168.1.10/share/子目录）"
                  />
                  <div class="webdav-cfg__grid">
                    <input v-model="sambaUser" class="webdav-cfg__input" type="text" placeholder="用户名（访客留空）" />
                    <input v-model="sambaPass" class="webdav-cfg__input" type="password" placeholder="密码（仅当前会话）" />
                  </div>
                  <input
                    v-model="sambaDomain"
                    class="webdav-cfg__input"
                    type="text"
                    placeholder="工作组 / 域（可选，如 WORKGROUP）"
                  />
                </template>
                <input
                  v-model="sambaBasePath"
                  class="webdav-cfg__input"
                  type="text"
                  placeholder="保存子目录（默认 /hmbb-playback）"
                />
                <div class="webdav-cfg__foot">
                  <label class="webdav-cfg__check">
                    <input v-model="sambaRemember" type="checkbox" />
                    <span>记住地址与用户名</span>
                  </label>
                  <button
                    class="btn btn--ghost btn--xs"
                    type="button"
                    :disabled="sambaTesting"
                    @click="runSambaTest"
                  >
                    {{ sambaTesting ? "测试中…" : "测试连接" }}
                  </button>
                </div>
              </div>

              <p v-if="sambaLastSaved" class="webdav-cfg__saved mono">
                Samba 已保存：{{ sambaLastSaved }}
              </p>
            </div>

            <p class="save-box__hint">
              按 FLV 帧边界无损直出保存（无需转码），可用 VLC / PotPlayer / IINA 直接播放。
            </p>
          </section>

          <!-- Segments list + batch save -->
          <section class="ctl">
            <div class="seg-head">
              <h3 class="ctl__title">
                <Icon name="history" :size="16" />当日片段（{{ visibleDaySegments.length }}）
              </h3>
              <label v-if="dayEvents.length > 0" class="webdav-cfg__check">
                <input v-model="onlyEventSegments" type="checkbox" />
                <span>仅含宝宝状态</span>
              </label>
            </div>

            <div class="batch-bar">
              <div class="batch-bar__sel">
                <button class="btn btn--ghost btn--xs" type="button" :disabled="batchActive" @click="selectAllVisibleSegments">
                  全选
                </button>
                <button
                  v-if="dayEvents.length > 0"
                  class="btn btn--ghost btn--xs"
                  type="button"
                  :disabled="batchActive"
                  @click="selectEventSegments"
                >
                  仅选事件
                </button>
                <button
                  v-if="selectedSegmentStarts.length > 0"
                  class="btn btn--ghost btn--xs"
                  type="button"
                  :disabled="batchActive"
                  @click="clearSegmentSelection"
                >
                  清空 ({{ selectedSegmentStarts.length }})
                </button>
              </div>
              <SegmentedControl
                v-model="batchChunkSec"
                :options="BATCH_CHUNK_OPTIONS"
                :disabled="batchActive"
                size="sm"
                aria-label="长片段分片时长"
              />
            </div>

            <div v-if="selectedSegmentStarts.length > 0 || batchActive" class="batch-actions batch-actions--3">
              <template v-if="!batchActive">
                <button
                  class="btn btn--primary btn--sm"
                  type="button"
                  :disabled="saving || webdavSaving || sambaSaving"
                  @click="startBatchSave('webdav')"
                >
                  <Icon name="cloud" :size="14" />
                  <span>WebDAV ({{ selectedSegmentStarts.length }})</span>
                </button>
                <button
                  class="btn btn--ghost btn--sm"
                  type="button"
                  :disabled="saving || webdavSaving || sambaSaving"
                  @click="startBatchSave('samba')"
                >
                  <Icon name="server" :size="14" />
                  <span>Samba ({{ selectedSegmentStarts.length }})</span>
                </button>
                <button
                  class="btn btn--ghost btn--sm"
                  type="button"
                  :disabled="saving || webdavSaving || sambaSaving"
                  @click="startBatchSave('local')"
                >
                  <Icon name="download" :size="14" />
                  <span>本地 ({{ selectedSegmentStarts.length }})</span>
                </button>
              </template>
              <div v-else class="batch-progress">
                <div class="batch-progress__row">
                  <span>
                    {{ batchMode === "local" ? "正在批量下载" : batchMode === "samba" ? "正在传 Samba" : "正在传 WebDAV" }}
                    {{ batchDone + batchFailed }}/{{ batchTotal }}
                    <template v-if="batchCurrentLabel"> · {{ batchCurrentLabel }}</template>
                  </span>
                  <button class="btn btn--ghost btn--xs" type="button" @click="cancelBatchSave">取消</button>
                </div>
                <div class="batch-progress__bar">
                  <div
                    class="batch-progress__fill"
                    :style="{ width: `${batchTotal ? ((batchDone + batchFailed) / batchTotal) * 100 : 0}%` }"
                  />
                </div>
              </div>
            </div>

            <div class="seg-list">
              <div
                v-for="seg in visibleDaySegments"
                :key="seg.startTime"
                class="seg-item"
                :class="{
                  'is-active':
                    playheadSec !== null && playheadSec >= seg.startTime && playheadSec <= seg.endTime,
                }"
              >
                <input
                  type="checkbox"
                  class="seg-item__chk"
                  :checked="isSegmentSelected(seg.startTime)"
                  :disabled="batchActive"
                  :aria-label="`选择 ${formatClockTime(seg.startTime)} 片段`"
                  @change="toggleSegmentSelect(seg.startTime)"
                />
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
                  :disabled="saving || webdavSaving || batchActive"
                  @click="saveSegment(seg)"
                >
                  <Icon name="download" :size="15" />
                </button>
                <button
                  class="icon-btn icon-btn--xs"
                  type="button"
                  title="保存该片段到 WebDAV"
                  aria-label="保存该片段到 WebDAV"
                  :disabled="webdavSaving || sambaSaving || saving || batchActive"
                  @click="saveSegmentToWebdav(seg)"
                >
                  <Icon name="cloud" :size="15" />
                </button>
                <button
                  class="icon-btn icon-btn--xs"
                  type="button"
                  title="保存该片段到 Samba"
                  aria-label="保存该片段到 Samba"
                  :disabled="sambaSaving || webdavSaving || saving || batchActive"
                  @click="saveSegmentToSamba(seg)"
                >
                  <Icon name="server" :size="15" />
                </button>
              </div>
            </div>
          </section>

          <!-- Events list -->
          <section v-if="filteredDayEvents.length > 0" class="ctl">
            <h3 class="ctl__title"><Icon name="info" :size="16" />当日宝宝状态事件（{{ filteredDayEvents.length }} 条）</h3>
            <div class="seg-list seg-list--compact">
              <button
                v-for="(ev, idx) in filteredDayEvents"
                :key="`${ev.timestamp}-${idx}`"
                class="seg-item seg-item--event"
                type="button"
                @click="playAt(ev.timestamp)"
              >
                <span class="mono">{{ formatClockTime(ev.timestamp) }}</span>
                <span class="status-tag" :class="`status-tag--${resolveBabyStatus(ev).tone}`">
                  {{ resolveBabyStatus(ev).label }}
                </span>
                <span v-if="ev.details" class="seg-item__ev">{{ ev.details }}</span>
              </button>
            </div>
          </section>
        </template>
      </aside>
      </template>

      <template v-else>
      <!-- ---------- cloud preview stage ---------- -->
      <section class="card stage">
        <div ref="stageFrameEl" class="stage__frame">
          <template v-if="cloudPreviewItem">
            <div v-if="cloudPreviewLoading" class="stage__overlay">
              <span class="spinner" />
              <h2>正在加载云端{{ cloudPreviewIsVideo ? "视频" : "图片" }}…</h2>
              <p class="stage__hint mono">{{ cloudItemFilename(cloudPreviewItem) }}</p>
            </div>

            <div v-else-if="cloudPreviewError === 'expired'" class="stage__overlay stage__overlay--warn">
              <Icon name="warning" :size="40" />
              <h2>云端文件已过期</h2>
              <p class="stage__msg">
                该{{ cloudPreviewIsVideo ? "视频" : "图片" }}已在云端过期或被清理，列表中的这条记录可能已失效。
              </p>
              <button class="btn btn--primary" type="button" @click="loadCloudList(true)">
                <Icon name="refresh" :size="16" />
                <span>刷新列表</span>
              </button>
            </div>

            <div v-else-if="cloudPreviewError === 'failed'" class="stage__overlay stage__overlay--error">
              <Icon name="error" :size="40" />
              <h2>预览加载失败</h2>
              <p class="stage__msg">无法通过本地网关获取该文件，请确认网关已启动且网络正常后重试。</p>
              <button class="btn btn--primary" type="button" @click="previewCloudItem(cloudPreviewItem)">
                <Icon name="refresh" :size="16" />
                <span>重试</span>
              </button>
            </div>

            <div v-else-if="IS_MOCK" class="stage__mock" aria-hidden="true">
              <div class="stage__mock-label">
                <Icon :name="cloudPreviewIsVideo ? 'video' : 'image'" :size="28" />
                <span>
                  演示模式 · {{ cloudItemTitle(cloudPreviewItem) }} · {{ formatCloudTime(cloudPreviewItem.eventTime) }}
                </span>
              </div>
            </div>

            <video
              v-else-if="cloudPreviewIsVideo"
              :key="cloudPreviewItem.mediaId"
              class="stage__video"
              :src="cloudPreviewUrl"
              controls
              playsinline
              preload="metadata"
              @error="onCloudPreviewMediaError"
            />
            <img
              v-else
              :key="cloudPreviewItem.mediaId"
              class="stage__img"
              :src="cloudPreviewUrl"
              :alt="cloudItemFilename(cloudPreviewItem)"
              @error="onCloudPreviewMediaError"
            />

            <div v-if="!cloudPreviewLoading && !cloudPreviewError" class="hud hud--cloud">
              <span class="hud__tag">{{ cloudPreviewIsVideo ? "视频" : "图片" }}</span>
              <span class="hud__meta">
                {{ formatCloudTime(cloudPreviewItem.eventTime) }} · {{ cloudItemTitle(cloudPreviewItem) }}
              </span>
              <span class="hud__spacer" />
              <button
                class="hud__btn"
                :class="{ 'is-on': isCloudSelected(cloudPreviewItem.id) }"
                type="button"
                :title="isCloudSelected(cloudPreviewItem.id) ? '取消勾选' : '勾选以批量保存'"
                :aria-label="isCloudSelected(cloudPreviewItem.id) ? '取消勾选' : '勾选以批量保存'"
                :disabled="cloudBatchActive"
                @click="toggleCloudSelect(cloudPreviewItem.id)"
              >
                <Icon name="check" :size="18" />
              </button>
              <button
                class="hud__btn"
                type="button"
                title="下载到本地"
                aria-label="下载到本地"
                :disabled="cloudBusy"
                @click="saveCloudItem(cloudPreviewItem, 'local')"
              >
                <Icon name="download" :size="18" />
              </button>
              <button
                class="hud__btn"
                type="button"
                title="保存到 WebDAV"
                aria-label="保存到 WebDAV"
                :disabled="cloudBusy"
                @click="saveCloudItem(cloudPreviewItem, 'webdav')"
              >
                <span v-if="isCloudItemSaving(cloudPreviewItem, 'webdav')" class="spinner spinner--sm" />
                <Icon v-else name="cloud" :size="18" />
              </button>
              <button
                class="hud__btn"
                type="button"
                title="保存到 Samba"
                aria-label="保存到 Samba"
                :disabled="cloudBusy"
                @click="saveCloudItem(cloudPreviewItem, 'samba')"
              >
                <span v-if="isCloudItemSaving(cloudPreviewItem, 'samba')" class="spinner spinner--sm" />
                <Icon v-else name="server" :size="18" />
              </button>
              <button
                class="hud__btn"
                type="button"
                :title="isFullscreen ? '退出全屏' : '全屏'"
                :aria-label="isFullscreen ? '退出全屏' : '全屏'"
                @click="toggleFullscreen"
              >
                <Icon :name="isFullscreen ? 'minimize' : 'maximize'" :size="18" />
              </button>
              <button class="hud__btn" type="button" title="关闭预览" aria-label="关闭预览" @click="closeCloudPreview">
                <Icon name="x" :size="18" />
              </button>
            </div>
          </template>

          <div v-else class="stage__overlay">
            <Icon name="cloud" :size="36" />
            <h2>{{ cloudState === "loading" ? "正在读取云端记录…" : "请选择右侧云端条目进行预览" }}</h2>
            <p class="stage__hint">
              与 Simshine App 同步的历史抓拍、自动生成的精彩视频和云端事件，可保存到本地 / WebDAV / Samba
            </p>
          </div>
        </div>

        <div v-if="cloudPreviewItem" class="cloud-meta">
          <span class="cloud-meta__name mono">{{ cloudItemFilename(cloudPreviewItem) }}</span>
          <span class="badge" :class="cloudPreviewItem.kind === 'video' ? 'badge--accent' : 'badge--muted'">
            {{ cloudPreviewItem.kind === "video" ? "视频" : "图片" }}
          </span>
          <span class="status-tag" :class="`status-tag--${cloudItemTone(cloudPreviewItem)}`">
            {{ cloudItemTitle(cloudPreviewItem) }}
          </span>
          <span class="cloud-meta__time">事件时间 {{ formatCloudTime(cloudPreviewItem.eventTime) }}</span>
          <span v-if="'createTime' in cloudPreviewItem" class="cloud-meta__time">
            生成时间 {{ formatCloudTime(cloudPreviewItem.createTime) }}
          </span>
        </div>
      </section>

      <!-- ---------- right sidebar: cloud tabs, filters, selection, items ---------- -->
      <aside class="card panel">
        <div class="panel__head">
          <h2>云端记录 · 抓拍与视频</h2>
          <button
            class="btn btn--ghost btn--sm"
            type="button"
            :disabled="cloudState === 'loading' || cloudBatchActive"
            @click="loadCloudList(true)"
          >
            <Icon name="refresh" :size="14" :class="{ spin: cloudState === 'loading' }" />
            <span>刷新列表</span>
          </button>
        </div>

        <SegmentedControl
          v-model="cloudTab"
          :options="CLOUD_TAB_OPTIONS"
          :disabled="cloudBatchActive"
          aria-label="云端记录类型"
        />

        <!-- Date jump (events): pick any historical day, e.g. in June, or clear for all dates -->
        <section v-if="cloudTab === 'events'" class="cloud-filter">
          <div class="cloud-filter__row">
            <label class="cloud-filter__field">
              <Icon name="calendar" :size="14" />
              <span>按日期查找</span>
              <input
                v-model="cloudFindDate"
                class="webdav-cfg__input cloud-filter__date"
                type="date"
                :disabled="cloudBatchActive"
                aria-label="按日期筛选云端事件"
              />
            </label>
            <button
              v-if="cloudFindDate"
              class="btn btn--ghost btn--xs"
              type="button"
              :disabled="cloudBatchActive"
              @click="cloudFindDate = ''"
            >
              全部日期
            </button>
          </div>
          <p class="cloud-filter__hint">
            可直接跳到历史记录（例如 6 月的任意一天）；留空则按时间倒序浏览全部事件。
          </p>
        </section>

        <div v-if="cloudState === 'loading'" class="panel__state">
          <span class="spinner" />
          <p>正在从 Simshine 云端读取{{ cloudTab === "moments" ? "精彩抓拍与视频" : "事件记录" }}…</p>
        </div>

        <div v-else-if="cloudState === 'error'" class="panel__state panel__state--error">
          <Icon name="warning" :size="28" />
          <p>{{ cloudError || "无法读取云端记录" }}</p>
          <button class="btn btn--primary btn--sm" type="button" @click="loadCloudList(true)">重试</button>
        </div>

        <div v-else-if="cloudState === 'empty'" class="panel__state">
          <Icon name="image" :size="28" />
          <p v-if="cloudFindDate">{{ cloudFindDate }} 没有云端事件，点击「全部日期」查看其他日期。</p>
          <p v-else>云端暂无{{ cloudTab === "moments" ? "精彩抓拍与视频" : "事件记录" }}。</p>
        </div>

        <template v-else-if="cloudState === 'ready'">
          <div class="cloud-summary">
            <span>共 {{ cloudTotal }} 条 · 已加载 {{ cloudItems.length }}</span>
            <button
              v-if="cloudHasMore"
              class="btn btn--ghost btn--xs"
              type="button"
              :disabled="cloudLoadingMore || cloudBatchActive"
              @click="loadCloudList(false)"
            >
              <span>{{ cloudLoadingMore ? "加载中…" : "加载更多" }}</span>
            </button>
          </div>

          <div class="batch-bar">
            <div class="batch-bar__sel">
              <button class="btn btn--ghost btn--xs" type="button" :disabled="cloudBatchActive" @click="selectAllCloudItems">
                全选
              </button>
              <button
                v-if="cloudSelectedIds.length > 0"
                class="btn btn--ghost btn--xs"
                type="button"
                :disabled="cloudBatchActive"
                @click="clearCloudSelection"
              >
                清空 ({{ cloudSelectedIds.length }})
              </button>
            </div>
          </div>

          <div v-if="cloudSelectedIds.length > 0 || cloudBatchActive" class="batch-actions batch-actions--3">
            <template v-if="!cloudBatchActive">
              <button
                class="btn btn--primary btn--sm"
                type="button"
                :disabled="cloudSavingId !== null"
                @click="startCloudBatchSave('webdav')"
              >
                <Icon name="cloud" :size="14" />
                <span>WebDAV ({{ cloudSelectedIds.length }})</span>
              </button>
              <button
                class="btn btn--ghost btn--sm"
                type="button"
                :disabled="cloudSavingId !== null"
                @click="startCloudBatchSave('samba')"
              >
                <Icon name="server" :size="14" />
                <span>Samba ({{ cloudSelectedIds.length }})</span>
              </button>
              <button
                class="btn btn--ghost btn--sm"
                type="button"
                :disabled="cloudSavingId !== null"
                @click="startCloudBatchSave('local')"
              >
                <Icon name="download" :size="14" />
                <span>本地 ({{ cloudSelectedIds.length }})</span>
              </button>
            </template>
            <div v-else class="batch-progress">
              <div class="batch-progress__row">
                <span>
                  {{ cloudBatchTarget === "local" ? "正在批量下载" : cloudBatchTarget === "samba" ? "正在传 Samba" : "正在传 WebDAV" }}
                  {{ cloudBatchDone + cloudBatchFailed }}/{{ cloudBatchTotal }}
                  <template v-if="cloudBatchCurrentLabel"> · {{ cloudBatchCurrentLabel }}</template>
                </span>
                <button class="btn btn--ghost btn--xs" type="button" @click="cancelCloudBatchSave">取消</button>
              </div>
              <div class="batch-progress__bar">
                <div
                  class="batch-progress__fill"
                  :style="{ width: `${cloudBatchTotal ? ((cloudBatchDone + cloudBatchFailed) / cloudBatchTotal) * 100 : 0}%` }"
                />
              </div>
            </div>
          </div>

          <!-- Storage targets: same WebDAV / Samba panels and payload builders as SD-card saving -->
          <section class="ctl">
            <h3 class="ctl__title"><Icon name="server" :size="16" />保存目标（WebDAV / Samba）</h3>

            <div class="webdav-cfg">
              <button class="webdav-cfg__toggle" type="button" @click="webdavSettingsOpen = !webdavSettingsOpen">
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
                  <button class="btn btn--ghost btn--xs" type="button" :disabled="webdavTesting" @click="runWebdavTest">
                    {{ webdavTesting ? "测试中…" : "测试连接" }}
                  </button>
                </div>
              </div>

              <p v-if="webdavLastSaved" class="webdav-cfg__saved mono">
                WebDAV 已保存：{{ webdavLastSaved }}
              </p>
            </div>

            <div class="webdav-cfg">
              <button class="webdav-cfg__toggle" type="button" @click="sambaSettingsOpen = !sambaSettingsOpen">
                <span>{{ sambaSettingsOpen ? "收起 Samba 设置" : "配置 Samba 共享" }}</span>
                <span v-if="sambaUseServer && sambaServerConfigured" class="badge badge--sm badge--success">已用网关预设</span>
                <span v-else-if="sambaShare.trim()" class="badge badge--sm badge--accent">已配置</span>
              </button>

              <div v-if="sambaSettingsOpen" class="webdav-cfg__form">
                <label v-if="sambaServerConfigured" class="webdav-cfg__check">
                  <input v-model="sambaUseServer" type="checkbox" />
                  <span>使用网关环境变量预设的 Samba</span>
                </label>
                <template v-if="!sambaUseServer || !sambaServerConfigured">
                  <input
                    v-model="sambaShare"
                    class="webdav-cfg__input"
                    type="text"
                    placeholder="共享路径（如 //192.168.1.10/baby 或 //192.168.1.10/share/子目录）"
                  />
                  <div class="webdav-cfg__grid">
                    <input v-model="sambaUser" class="webdav-cfg__input" type="text" placeholder="用户名（访客留空）" />
                    <input v-model="sambaPass" class="webdav-cfg__input" type="password" placeholder="密码（仅当前会话）" />
                  </div>
                  <input
                    v-model="sambaDomain"
                    class="webdav-cfg__input"
                    type="text"
                    placeholder="工作组 / 域（可选，如 WORKGROUP）"
                  />
                </template>
                <input
                  v-model="sambaBasePath"
                  class="webdav-cfg__input"
                  type="text"
                  placeholder="保存子目录（默认 /hmbb-playback）"
                />
                <div class="webdav-cfg__foot">
                  <label class="webdav-cfg__check">
                    <input v-model="sambaRemember" type="checkbox" />
                    <span>记住地址与用户名</span>
                  </label>
                  <button class="btn btn--ghost btn--xs" type="button" :disabled="sambaTesting" @click="runSambaTest">
                    {{ sambaTesting ? "测试中…" : "测试连接" }}
                  </button>
                </div>
              </div>

              <p v-if="sambaLastSaved" class="webdav-cfg__saved mono">
                Samba 已保存：{{ sambaLastSaved }}
              </p>
            </div>
          </section>

          <!-- Item list: preview on click, checkbox for batch save, per-item save buttons -->
          <section class="ctl">
            <h3 class="ctl__title">
              <Icon :name="cloudTab === 'moments' ? 'image' : 'info'" :size="16" />
              {{ cloudTab === "moments" ? "精彩抓拍与视频" : "云端事件" }}（{{ cloudItems.length }}）
            </h3>
            <div class="cloud-list">
              <div
                v-for="item in cloudItems"
                :key="item.id"
                class="cloud-item"
                :class="{ 'is-active': cloudPreviewId === item.id, 'is-selected': isCloudSelected(item.id) }"
              >
                <input
                  type="checkbox"
                  class="seg-item__chk"
                  :checked="isCloudSelected(item.id)"
                  :disabled="cloudBatchActive"
                  :aria-label="`选择 ${cloudItemFilename(item)}`"
                  @change="toggleCloudSelect(item.id)"
                />
                <button
                  class="cloud-item__thumb"
                  type="button"
                  :aria-label="`预览 ${cloudItemFilename(item)}`"
                  @click="previewCloudItem(item)"
                >
                  <img
                    v-if="!IS_MOCK && !cloudBrokenThumbs[item.id] && cloudShowThumb(item)"
                    :src="cloudThumbUrl(item)"
                    alt=""
                    loading="lazy"
                    @error="markCloudThumbBroken(item.id)"
                  />
                  <span v-else class="cloud-item__thumb-ph">
                    <Icon :name="item.kind === 'video' ? 'video' : 'image'" :size="22" />
                  </span>
                  <span class="cloud-item__kind" :class="item.kind === 'video' ? 'cloud-item__kind--video' : 'cloud-item__kind--image'">
                    {{ item.kind === "video" ? "视频" : "图片" }}
                  </span>
                  <span v-if="cloudBrokenThumbs[item.id]" class="cloud-item__expired">已失效</span>
                </button>
                <button class="cloud-item__body" type="button" @click="previewCloudItem(item)">
                  <span class="cloud-item__time mono">{{ formatCloudTime(item.eventTime) }}</span>
                  <span class="status-tag" :class="`status-tag--${cloudItemTone(item)}`">{{ cloudItemTitle(item) }}</span>
                  <span class="cloud-item__file">{{ cloudItemFilename(item) }}</span>
                </button>
                <div class="cloud-item__actions">
                  <button
                    class="icon-btn icon-btn--xs"
                    type="button"
                    title="下载到本地"
                    aria-label="下载到本地"
                    :disabled="cloudBusy"
                    @click="saveCloudItem(item, 'local')"
                  >
                    <Icon name="download" :size="15" />
                  </button>
                  <button
                    class="icon-btn icon-btn--xs"
                    type="button"
                    title="保存到 WebDAV"
                    aria-label="保存到 WebDAV"
                    :disabled="cloudBusy"
                    @click="saveCloudItem(item, 'webdav')"
                  >
                    <span v-if="isCloudItemSaving(item, 'webdav')" class="spinner spinner--sm" />
                    <Icon v-else name="cloud" :size="15" />
                  </button>
                  <button
                    class="icon-btn icon-btn--xs"
                    type="button"
                    title="保存到 Samba"
                    aria-label="保存到 Samba"
                    :disabled="cloudBusy"
                    @click="saveCloudItem(item, 'samba')"
                  >
                    <span v-if="isCloudItemSaving(item, 'samba')" class="spinner spinner--sm" />
                    <Icon v-else name="server" :size="15" />
                  </button>
                </div>
              </div>
            </div>
          </section>
        </template>
      </aside>
      </template>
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
  gap: 8px;
}

.save-box__actions--3 {
  grid-template-columns: repeat(3, 1fr);
}

.batch-actions--3 {
  grid-template-columns: repeat(3, 1fr);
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

.stage__status {
  position: absolute;
  top: 12px;
  left: 12px;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  pointer-events: none;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  color: #fff;
  background: rgba(15, 23, 42, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.18);
  backdrop-filter: blur(6px);
}

.status-pill--danger {
  border-color: rgba(239, 68, 68, 0.65);
  background: rgba(127, 29, 29, 0.78);
}

.status-pill--warn {
  border-color: rgba(245, 158, 11, 0.65);
  background: rgba(120, 53, 15, 0.78);
}

.status-pill--sleep {
  border-color: rgba(129, 140, 248, 0.65);
  background: rgba(49, 46, 129, 0.78);
}

.status-pill__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.status-pill__detail {
  font-weight: 400;
  color: rgba(255, 255, 255, 0.84);
}

.timeline__event {
  position: absolute;
  top: 2px;
  width: 6px;
  height: 24px;
  margin-left: -3px;
  padding: 0;
  border: 1px solid rgba(0, 0, 0, 0.45);
  border-radius: 3px;
  cursor: pointer;
  z-index: 1;
}

.timeline__event:hover {
  transform: scaleX(1.35);
}

.save-box__row--col {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
}

.save-box__row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.custom-min {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-2);
}

.custom-min__input {
  width: 52px;
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: rgba(10, 14, 19, 0.75);
  color: var(--text);
  font-size: 12px;
  text-align: center;
}

.seg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.batch-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.batch-bar__sel {
  display: flex;
  align-items: center;
  gap: 6px;
}

.batch-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.batch-progress {
  grid-column: 1 / -1;
  display: grid;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid rgba(56, 189, 248, 0.3);
  background: rgba(56, 189, 248, 0.08);
  font-size: 12px;
}

.batch-progress__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.batch-progress__bar {
  height: 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  overflow: hidden;
}

.batch-progress__fill {
  height: 100%;
  background: var(--accent, #38bdf8);
  transition: width 0.2s ease;
}

.seg-item__chk {
  flex-shrink: 0;
  cursor: pointer;
}

.status-tag {
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.status-tag--danger {
  background: rgba(239, 68, 68, 0.2);
  color: #fca5a5;
}

.status-tag--warn {
  background: rgba(245, 158, 11, 0.2);
  color: #fcd34d;
}

.status-tag--sleep {
  background: rgba(129, 140, 248, 0.2);
  color: #c7d2fe;
}

.status-tag--info {
  background: rgba(56, 189, 248, 0.2);
  color: #7dd3fc;
}

@media (max-width: 1080px) {
  .pb__layout {
    grid-template-columns: 1fr;
  }
}
</style>
