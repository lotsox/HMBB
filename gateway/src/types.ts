/**
 * Shared gateway types.
 *
 * The browser-facing shapes are a 1:1 copy of `web/src/types.ts`; the browser must never see
 * any upstream credential (`token`, `USERUID`, `xp2pInfo`, `deviceSecrect`, ...).
 */
import type { CameraCommand, PtzDirection, QualityLevel } from "./commands.js";

export type { CameraCommand, PtzDirection };

/** Tracking mode, matching the browser contract. */
export type TrackMode = 0 | 1 | 2;
/** Cry-detection sensitivity, matching the browser contract. */
export type CryLevel = 0 | 1 | 2;
/** Flip axis, matching the browser contract. */
export type FlipAxis = "horizontal" | "vertical";

/** Streaming protocol used by a camera. */
export type Protocol = "tencent" | "tutk" | "unknown";

/** Tri-state online flag; `unknown` when the status endpoint could not be queried. */
export type OnlineStatus = "online" | "offline" | "unknown";

/**
 * Strict whitelist of the fields exposed for a camera. Keep this in sync with
 * `web/src/types.ts` -- never add raw upstream fields here.
 */
export interface DeviceItem {
  deviceId: string;
  deviceName: string;
  p2pDeviceName: string;
  online: boolean;
  onlineStatus: OnlineStatus;
  deviceType: string;
  productId: string;
  protocol: Protocol;
  /** False only for a shared device whose `permissionControl` is explicitly disabled. */
  canControl: boolean;
}

/** Credentials obtained from the official Simshine login endpoint, kept in server memory only. */
export interface UpstreamCredentials {
  token: string;
  userId: string;
  phone: string;
  displayName: string;
  uniqueDevice: string;
}

/** Result of `UpstreamClient.login()`. */
export type LoginResult =
  | { ok: true; credentials: UpstreamCredentials }
  | { ok: false; reason: "sms_verification_required" | "invalid_credentials"; message: string };

/** A short-lived authorization to open a relay stream for one device. */
export interface PlaybackGrant {
  deviceId: string;
  xp2pInfo: string;
  productId: string;
  p2pDeviceName: string;
  quality: QualityLevel;
  expiresAt: number;
  /** Grants without `mode` (or `mode === "live"`) are live-only; `"playback"` grants are playback-only. */
  mode?: "live" | "playback";
  /** Authorized Unix start timestamp in seconds when `mode === "playback"`. */
  startTime?: number;
}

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

export interface PlaybackRecordsResult {
  gmZone: number;
  dates: string[];
  segments: PlaybackSegment[];
  events: PlaybackEvent[];
  empty: boolean;
}

/** Allowed quality levels, re-exported for route validation. */
export const QUALITY_LEVELS: readonly QualityLevel[] = [
  "super2k",
  "super3k",
  "super4k",
  "high",
  "standard",
];

/** Browser-facing quality alias, matching `web/src/types.ts`. */
export type LiveQuality = QualityLevel;

/** Success payload for a Tencent live session. */
export interface LiveTencentResponse {
  ok: true;
  mode: "tencent";
  streamUrl: string;
  /** Seconds until `streamUrl` expires. */
  expiresIn: number;
}

/** TUTK devices are listed but cannot be streamed by this gateway yet. */
export interface LiveTutkResponse {
  ok: true;
  mode: "tutk";
  reason: "protocol_unsupported";
}

export type LiveResponse = LiveTencentResponse | LiveTutkResponse;

export interface CommandOkResponse {
  ok: true;
  relayed: boolean;
  /** The relay only forwards; the device has not acknowledged the command yet. */
  confirmed: boolean;
  message: string;
}

export interface SessionInfo {
  displayName?: string;
}

export interface CaptchaValidatePayload {
  captchaId?: string;
  lotNumber: string;
  captchaOutput: string;
  passToken: string;
  genTime: string;
}

export type SendSmsResult =
  | { ok: true }
  | { ok: false; reason: "sms_send_failed"; message: string };

/* ------------------------------------------------------------ cloud media */

/** Kind of a cloud-stored snapshot / moment. */
export type CloudMediaKind = "image" | "video";

/**
 * One entry of the device's cloud event log (`event/event/v2/getBabyEventsByDeviceId`).
 *
 * `mediaId` is an opaque, session-scoped handle minted by the gateway. The browser never sees the
 * underlying OSS `url` or the `secretName` decryption key -- both stay inside {@link Session}.
 */
export interface CloudEventItem {
  id: string;
  mediaId: string;
  deviceId: string;
  eventTime: string;
  eventType: string;
  kind: CloudMediaKind;
  filename: string;
}

/**
 * One auto-generated moment (`event/marvellous/v6/getMarvellousInfo`). `thumbMediaId` addresses
 * the (also opaque) thumbnail of a video moment; it is omitted for image moments.
 */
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

/** Page of cloud items; `hasMore` mirrors the upstream `total` against the requested page. */
export interface CloudListResult<T> {
  items: T[];
  total: number;
  pageNum: number;
  pageSize: number;
  hasMore: boolean;
}

/** Name of the HttpOnly browser session cookie. */
export const SID_COOKIE = "sid";
