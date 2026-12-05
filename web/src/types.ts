import type { IconName } from "./icons";

/* ------------------------------------------------------------------ */
/* Gateway contract types                                               */
/* ------------------------------------------------------------------ */

export type Protocol = "tencent" | "tutk" | "unknown";

export interface DeviceItem {
  deviceId: string;
  deviceName: string;
  p2pDeviceName: string;
  online: boolean;
  deviceType: string;
  productId: string;
  protocol: Protocol;
}

export type LiveQuality = "super2k" | "super4k" | "high" | "standard";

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
  | { type: "led"; enabled: boolean };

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
  { value: "super4k", label: "4K 超清" },
  { value: "high", label: "高清" },
  { value: "standard", label: "标清" },
];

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
