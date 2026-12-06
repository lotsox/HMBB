import type { IconName } from "./icons";

/* ------------------------------------------------------------------ */
/* Gateway contract types                                               */
/* ------------------------------------------------------------------ */

export type Protocol = "tencent" | "tutk" | "unknown";

export type OnlineStatus = "online" | "offline" | "unknown";

export interface DeviceItem {
  deviceId: string;
  deviceName: string;
  p2pDeviceName: string;
  online: boolean;
  onlineStatus?: OnlineStatus;
  deviceType: string;
  productId: string;
  protocol: Protocol;
  canControl?: boolean;
}

export type LiveQuality = "super2k" | "super3k" | "super4k" | "high" | "standard";

export type PtzDirection = "UP" | "DOWN" | "LEFT" | "RIGHT";
export type TrackMode = 0 | 1 | 2;
export type CryLevel = 0 | 1 | 2;
export type FlipAxis = "horizontal" | "vertical";

/** Tagged union — must stay identical to the gateway's `CameraCommand`. */
export type CameraCommand =
  | { type: "ptz"; direction: PtzDirection }
  | { type: "ptz_track"; mode: TrackMode }
  | { type: "night_vision"; forceIr: boolean }
  | { type: "cry_sensitivity"; level: CryLevel }
  | { type: "sleep_tracking"; enabled: boolean }
  | { type: "flip"; axis: FlipAxis; enabled: boolean }
  | { type: "watermark"; disabled: boolean }
  | { type: "led"; enabled: boolean }
  | { type: "playback_speed"; speed: PlaybackSpeed };

export type PlaybackSpeed = 1 | 2 | 4;

export interface PlaybackSegment {
  startTime: number;
  endTime: number;
}

export interface PlaybackEvent {
  timestamp: number;
  endTime: number;
  eventType: string;
  duration: number;
  details: string;
}

export interface PlaybackRecordsResponse {
  ok: true;
  mode: "tencent" | "tutk";
  reason?: string;
  gmZone?: number;
  dates?: string[];
  segments?: PlaybackSegment[];
  events?: PlaybackEvent[];
  empty?: boolean;
}

export interface PlaybackStreamResponse {
  ok: true;
  mode: "tencent";
  startTime: number;
  streamUrl: string;
  downloadUrl: string;
  expiresIn: number;
}

export interface WebdavConfigInput {
  url?: string;
  username?: string;
  password?: string;
  basePath?: string;
  useServerConfig?: boolean;
}

export interface WebdavStatusResponse {
  ok: true;
  serverConfigured: boolean;
  basePath: string;
}

export interface WebdavSaveResponse {
  ok: true;
  remotePath: string;
  bytes: number;
  duration: number;
}

export interface SambaConfigInput {
  share?: string;
  username?: string;
  password?: string;
  domain?: string;
  basePath?: string;
  useServerConfig?: boolean;
}

export interface SambaStatusResponse {
  ok: true;
  serverConfigured: boolean;
  basePath: string;
}

export interface SambaSaveResponse {
  ok: true;
  remotePath: string;
  bytes: number;
  duration: number;
}

/* ------------------------------------------------------------------ */
/* Cloud records & auto-generated moments                               */
/* ------------------------------------------------------------------ */

export type CloudMediaKind = "image" | "video";

export interface CloudEventItem {
  id: string;
  mediaId: string;
  deviceId: string;
  eventTime: string;
  eventType: string;
  kind: CloudMediaKind;
  filename: string;
}

export interface CloudMomentItem {
  id: string;
  mediaId: string;
  thumbMediaId?: string;
  deviceId: string;
  eventTime: string;
  createTime: string;
  kind: CloudMediaKind;
  filename: string;
}

export interface CloudListResponse<T> {
  ok: true;
  items: T[];
  total: number;
  pageNum: number;
  pageSize: number;
  hasMore: boolean;
}

export interface CloudSaveResponse {
  ok: true;
  remotePath: string;
  bytes: number;
}

export interface LiveTencentResponse {
  ok: true;
  mode: "tencent";
  streamUrl: string;
  /** Seconds until `streamUrl` expires. */
  expiresIn: number;
}

export interface LiveTutkResponse {
  ok: true;
  mode: "tutk";
  reason: "protocol_unsupported";
}

export type LiveResponse = LiveTencentResponse | LiveTutkResponse;

export interface CommandOkResponse {
  ok: true;
  relayed: boolean;
  /** `false` means the gateway only queued the command on the local relay. */
  confirmed?: boolean;
  message?: string;
}

export interface SessionInfo {
  displayName?: string;
}

/* ------------------------------------------------------------------ */
/* Shared UI constants                                                  */
/* ------------------------------------------------------------------ */

export interface SegmentOption<T> {
  value: T;
  label: string;
  icon?: IconName;
}

export const QUALITY_OPTIONS: ReadonlyArray<SegmentOption<LiveQuality>> = [
  { value: "super2k", label: "2K 超清" },
  { value: "super3k", label: "3K 超清" },
  { value: "super4k", label: "4K 超清" },
  { value: "high", label: "高清" },
  { value: "standard", label: "标清" },
];

/**
 * Pick the quality menu that matches the camera model. baby2/30 only supports 2K,
 * baby3/33 is a 3K device and baby4/37 is 4K; every model also supports 高清/标清.
 * Unknown models keep the full list so the selector is never empty.
 */
export function qualityOptionsForDevice(deviceType: string): ReadonlyArray<SegmentOption<LiveQuality>> {
  const type = (deviceType || "").trim().toLowerCase();
  let superQuality: LiveQuality | null = null;

  if (type === "30" || type.startsWith("baby2")) superQuality = "super2k";
  else if (type === "33" || type.startsWith("baby3")) superQuality = "super3k";
  else if (type === "37" || type.startsWith("baby4")) superQuality = "super4k";

  if (!superQuality) return QUALITY_OPTIONS;

  const superOption = QUALITY_OPTIONS.find(option => option.value === superQuality);
  const fallbackOptions = QUALITY_OPTIONS.filter(
    option => option.value === "high" || option.value === "standard",
  );
  return superOption ? [superOption, ...fallbackOptions] : QUALITY_OPTIONS;
}

export const PROTOCOL_LABEL: Record<Protocol, string> = {
  tencent: "腾讯云协议",
  tutk: "TUTK 旧版协议",
  unknown: "未知协议",
};

export interface CaptchaValidatePayload {
  captchaId?: string;
  lotNumber: string;
  captchaOutput: string;
  passToken: string;
  genTime: string;
}

export const SMS_VERIFICATION_MESSAGE = "检测到新设备登录，请完成短信验证后继续";
