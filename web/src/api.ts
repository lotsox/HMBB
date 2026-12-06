import type {
  CameraCommand,
  CaptchaValidatePayload,
  CommandOkResponse,
  CryLevel,
  DeviceItem,
  LiveQuality,
  LiveResponse,
  PlaybackRecordsResponse,
  PlaybackStreamResponse,
  SambaConfigInput,
  SambaSaveResponse,
  SambaStatusResponse,
  SessionInfo,
  TrackMode,
  WebdavConfigInput,
  WebdavSaveResponse,
  WebdavStatusResponse,
} from "./types";

/** `VITE_MOCK=1` → built-in mock data, no gateway required (standalone UI preview). */
export const IS_MOCK = import.meta.env?.VITE_MOCK === "1";

const API_BASE = "/api";

/* ------------------------------------------------------------------ */
/* Errors                                                               */
/* ------------------------------------------------------------------ */

/** Thrown for every non-2xx or `ok: false` gateway response. */
export class ApiError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, reason: string, message?: string) {
    super(message ?? reason);
    this.name = "ApiError";
    this.status = status;
    this.reason = reason;
  }
}

export function describeError(err: unknown): string {
  if (err instanceof ApiError) return err.message || err.reason;
  if (err instanceof Error && err.message) return err.message;
  return "发生未知错误，请稍后重试";
}

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

/** Register the app-wide "session expired" reaction ( invoked on every 401 ). */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

interface ErrorBody {
  ok?: unknown;
  reason?: unknown;
  message?: unknown;
}

async function readBody(res: Response): Promise<ErrorBody | null> {
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as ErrorBody;
  } catch {
    return null;
  }
}

/**
 * Single fetch helper. Always uses the HttpOnly session cookie
 * (`credentials: "same-origin"`) and never touches Web Storage.
 */
async function request<T>(path: string, init: { method?: string; body?: string } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: init.method ?? "GET",
      body: init.body,
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
  } catch {
    throw new ApiError(0, "network_error", "无法连接本地网关（127.0.0.1:19000），请确认网关服务已启动");
  }

  const body = await readBody(res);
  if (!res.ok || body?.ok === false) {
    const reason = typeof body?.reason === "string" && body.reason ? body.reason : `http_${res.status}`;
    const message = typeof body?.message === "string" && body.message ? body.message : undefined;
    // Only an expired/invalid gateway session logs the user out. Remote storage auth errors
    // (WebDAV/Samba 401) and `409 retry_required` must never clear the user's gateway session.
    const isRemoteStorageError =
      reason === "samba_error" ||
      reason === "samba_invalid" ||
      reason === "webdav_error" ||
      reason === "webdav_invalid";
    if (res.status === 401 && !isRemoteStorageError) unauthorizedHandler?.();
    throw new ApiError(res.status, reason, message);
  }
  return body as T;
}

/* ------------------------------------------------------------------ */
/* HTTP implementation (real gateway)                                   */
/* ------------------------------------------------------------------ */

const httpApi = {
  async login(phone: string, pwd: string, code?: string): Promise<SessionInfo> {
    const payload: Record<string, string> = { phone, pwd };
    if (code && code.trim().length > 0) {
      payload.code = code.trim();
    }
    return request<SessionInfo & { ok: true }>("/auth/login", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async sendSmsVerify(phone: string, captcha: CaptchaValidatePayload): Promise<void> {
    await request<{ ok: true }>("/auth/send-sms", {
      method: "POST",
      body: JSON.stringify({ phone, captcha }),
    });
  },

  async logout(): Promise<void> {
    await request<void>("/auth/logout", { method: "POST" });
  },

  async me(): Promise<SessionInfo> {
    return request<SessionInfo & { ok: true }>("/auth/me");
  },

  async listDevices(): Promise<DeviceItem[]> {
    const res = await request<{ ok: true; devices?: DeviceItem[] }>("/devices");
    return Array.isArray(res.devices) ? res.devices : [];
  },

  async live(deviceId: string, quality: LiveQuality): Promise<LiveResponse> {
    const id = encodeURIComponent(deviceId);
    return request<LiveResponse>(`/devices/${id}/live?quality=${encodeURIComponent(quality)}`);
  },

  async command(deviceId: string, command: CameraCommand): Promise<CommandOkResponse> {
    const id = encodeURIComponent(deviceId);
    return request<CommandOkResponse>(`/devices/${id}/command`, {
      method: "POST",
      body: JSON.stringify(command),
    });
  },

  async playbackRecords(deviceId: string): Promise<PlaybackRecordsResponse> {
    const id = encodeURIComponent(deviceId);
    return request<PlaybackRecordsResponse>(`/devices/${id}/playback/records`);
  },

  async playbackStream(deviceId: string, startTime: number): Promise<PlaybackStreamResponse> {
    const id = encodeURIComponent(deviceId);
    return request<PlaybackStreamResponse>(
      `/devices/${id}/playback/stream?startTime=${encodeURIComponent(String(Math.floor(startTime)))}`,
    );
  },

  async webdavStatus(): Promise<WebdavStatusResponse> {
    return request<WebdavStatusResponse>("/webdav/status");
  },

  async testWebdav(config: WebdavConfigInput): Promise<{ ok: true; message?: string }> {
    return request<{ ok: true; message?: string }>("/webdav/test", {
      method: "POST",
      body: JSON.stringify(config),
    });
  },

  async savePlaybackToWebdav(
    deviceId: string,
    startTime: number,
    duration: number,
    webdav: WebdavConfigInput,
  ): Promise<WebdavSaveResponse> {
    const id = encodeURIComponent(deviceId);
    return request<WebdavSaveResponse>(`/devices/${id}/playback/save-webdav`, {
      method: "POST",
      body: JSON.stringify({ startTime: Math.floor(startTime), duration: Math.floor(duration), webdav }),
    });
  },

  async sambaStatus(): Promise<SambaStatusResponse> {
    return request<SambaStatusResponse>("/samba/status");
  },

  async testSamba(config: SambaConfigInput): Promise<{ ok: true; message?: string }> {
    return request<{ ok: true; message?: string }>("/samba/test", {
      method: "POST",
      body: JSON.stringify(config),
    });
  },

  async savePlaybackToSamba(
    deviceId: string,
    startTime: number,
    duration: number,
    samba: SambaConfigInput,
  ): Promise<SambaSaveResponse> {
    const id = encodeURIComponent(deviceId);
    return request<SambaSaveResponse>(`/devices/${id}/playback/save-samba`, {
      method: "POST",
      body: JSON.stringify({ startTime: Math.floor(startTime), duration: Math.floor(duration), samba }),
    });
  },
};

/* ------------------------------------------------------------------ */
/* Mock implementation (VITE_MOCK=1)                                    */
/* ------------------------------------------------------------------ */

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const jitter = (base = 220): Promise<void> => sleep(base + Math.random() * 240);

export const MOCK_DEVICES: readonly DeviceItem[] = [
  {
    deviceId: "HMBB-B4-7F3A21",
    deviceName: "婴儿房",
    p2pDeviceName: "BABY4-7F3A21",
    online: true,
    onlineStatus: "online",
    deviceType: "baby4",
    productId: "SIMSHINE_BABY4",
    protocol: "tencent",
    canControl: true,
  },
  {
    deviceId: "HMBB-B3-2C91D0",
    deviceName: "客厅",
    p2pDeviceName: "TUTK-2C91D0",
    online: true,
    onlineStatus: "unknown",
    deviceType: "baby3",
    productId: "SIMSHINE_BABY3",
    protocol: "tutk",
    canControl: true,
  },
];

interface MockSettings {
  forceIr: boolean;
  trackMode: TrackMode;
  cryLevel: CryLevel;
  sleepTracking: boolean;
  flipH: boolean;
  flipV: boolean;
  led: boolean;
  watermarkDisabled: boolean;
}

const defaultSettings = (): MockSettings => ({
  forceIr: false,
  trackMode: 0,
  cryLevel: 1,
  sleepTracking: false,
  flipH: false,
  flipV: false,
  led: true,
  watermarkDisabled: false,
});

const mockSettings = new Map<string, MockSettings>();
let mockSession: SessionInfo | null = null;

function findMockDevice(deviceId: string): DeviceItem {
  const device = MOCK_DEVICES.find(d => d.deviceId === deviceId);
  if (!device) throw new ApiError(404, "not_found", "未找到该设备");
  return device;
}

export const mockApi = {
  /** Any valid phone works. Password `sms` → simulates SMS verification until code is given; `wrong` → bad credentials. */
  async login(phone: string, pwd: string, code?: string): Promise<SessionInfo> {
    await jitter(400);
    const secret = pwd.trim().toLowerCase();
    if (secret === "sms" && !(code && code.trim().length >= 4)) {
      throw new ApiError(403, "sms_verification_required", "需要短信验证");
    }
    if (secret === "wrong") throw new ApiError(401, "invalid_credentials", "手机号或密码错误");
    if (!/^1\d{10}$/.test(phone)) throw new ApiError(400, "invalid_phone", "请输入正确的手机号");
    mockSession = { displayName: `用户 ${phone.slice(-4)}` };
    return { ...mockSession };
  },

  async sendSmsVerify(_phone: string, _captcha: CaptchaValidatePayload): Promise<void> {
    await jitter(300);
  },

  async logout(): Promise<void> {
    await sleep(150);
    mockSession = null;
  },

  async me(): Promise<SessionInfo> {
    await sleep(150);
    if (!mockSession) throw new ApiError(401, "unauthorized", "未登录");
    return { ...mockSession };
  },

  async listDevices(): Promise<DeviceItem[]> {
    await jitter();
    return MOCK_DEVICES.map(d => ({ ...d }));
  },

  async live(deviceId: string, quality: LiveQuality): Promise<LiveResponse> {
    await jitter(450);
    const device = findMockDevice(deviceId);
    if (!device.online) throw new ApiError(409, "offline", "设备离线");
    if (device.protocol !== "tencent") {
      return { ok: true, mode: "tutk", reason: "protocol_unsupported" };
    }
    return {
      ok: true,
      mode: "tencent",
      streamUrl: `/live/mock/${deviceId}/${quality}.flv?token=mock-token`,
      expiresIn: 3600,
    };
  },

  async command(deviceId: string, command: CameraCommand): Promise<CommandOkResponse> {
    await jitter();
    const device = findMockDevice(deviceId);
    if (!device.online) throw new ApiError(409, "offline", "设备离线，指令未送达");

    const current = mockSettings.get(deviceId) ?? defaultSettings();
    const next: MockSettings = { ...current };
    switch (command.type) {
      case "night_vision":
        next.forceIr = command.forceIr;
        break;
      case "ptz_track":
        next.trackMode = command.mode;
        break;
      case "cry_sensitivity":
        next.cryLevel = command.level;
        break;
      case "sleep_tracking":
        next.sleepTracking = command.enabled;
        break;
      case "flip":
        if (command.axis === "horizontal") next.flipH = command.enabled;
        else next.flipV = command.enabled;
        break;
      case "watermark":
        next.watermarkDisabled = command.disabled;
        break;
      case "led":
        next.led = command.enabled;
        break;
      case "ptz":
      case "playback_speed":
        break;
    }
    mockSettings.set(deviceId, next);
    return { ok: true, relayed: true, confirmed: true };
  },

  async playbackRecords(deviceId: string): Promise<PlaybackRecordsResponse> {
    await jitter(350);
    const device = findMockDevice(deviceId);
    if (!device.online) throw new ApiError(409, "offline", "设备离线");
    if (device.protocol !== "tencent") {
      return { ok: true, mode: "tutk", reason: "protocol_unsupported" };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const today = new Date().toISOString().slice(0, 10);
    return {
      ok: true,
      mode: "tencent",
      gmZone: 8,
      dates: [today],
      segments: [
        { startTime: nowSec - 7200, endTime: nowSec - 5400 },
        { startTime: nowSec - 3600, endTime: nowSec - 600 },
      ],
      events: [
        {
          timestamp: nowSec - 2400,
          endTime: nowSec - 2370,
          eventType: "cry",
          duration: 30,
          details: "宝宝哭声提醒",
        },
      ],
      empty: false,
    };
  },

  async playbackStream(deviceId: string, startTime: number): Promise<PlaybackStreamResponse> {
    await jitter(300);
    const device = findMockDevice(deviceId);
    if (!device.online) throw new ApiError(409, "offline", "设备离线");
    const ts = Math.floor(startTime);
    return {
      ok: true,
      mode: "tencent",
      startTime: ts,
      streamUrl: `/playback/${encodeURIComponent(deviceId)}.flv?grant=mock-grant`,
      downloadUrl: `/playback/${encodeURIComponent(deviceId)}/download?grant=mock-grant`,
      expiresIn: 60,
    };
  },

  async webdavStatus(): Promise<WebdavStatusResponse> {
    await sleep(120);
    return { ok: true, serverConfigured: false, basePath: "/hmbb-playback" };
  },

  async testWebdav(_config: WebdavConfigInput): Promise<{ ok: true; message?: string }> {
    await jitter(250);
    return { ok: true, message: "WebDAV 连接成功（演示模式）" };
  },

  async savePlaybackToWebdav(
    deviceId: string,
    startTime: number,
    duration: number,
    webdav: WebdavConfigInput,
  ): Promise<WebdavSaveResponse> {
    await jitter(500);
    const base = (webdav.basePath || "/hmbb-playback").replace(/\/+$/, "");
    return {
      ok: true,
      remotePath: `${base}/${deviceId}/hmbb-${Math.floor(startTime)}-${duration}s.flv`,
      bytes: 4_194_304,
      duration,
    };
  },

  async sambaStatus(): Promise<SambaStatusResponse> {
    await sleep(120);
    return { ok: true, serverConfigured: false, basePath: "/hmbb-playback" };
  },

  async testSamba(_config: SambaConfigInput): Promise<{ ok: true; message?: string }> {
    await jitter(250);
    return { ok: true, message: "Samba 连接成功（演示模式）" };
  },

  async savePlaybackToSamba(
    deviceId: string,
    startTime: number,
    duration: number,
    samba: SambaConfigInput,
  ): Promise<SambaSaveResponse> {
    await jitter(500);
    const base = (samba.basePath || "/hmbb-playback").replace(/\/+$/, "");
    return {
      ok: true,
      remotePath: `${base}/${deviceId}/hmbb-${Math.floor(startTime)}-${duration}s.flv`,
      bytes: 4_194_304,
      duration,
    };
  },

  settings(deviceId: string): MockSettings {
    return { ...(mockSettings.get(deviceId) ?? defaultSettings()) };
  },
};

/* ------------------------------------------------------------------ */
/* Public API                                                           */
/* ------------------------------------------------------------------ */

export const login = (phone: string, pwd: string, code?: string): Promise<SessionInfo> =>
  IS_MOCK ? mockApi.login(phone, pwd, code) : httpApi.login(phone, pwd, code);

export const sendSmsVerify = (phone: string, captcha: CaptchaValidatePayload): Promise<void> =>
  IS_MOCK ? mockApi.sendSmsVerify(phone, captcha) : httpApi.sendSmsVerify(phone, captcha);

export const logout = (): Promise<void> => (IS_MOCK ? mockApi.logout() : httpApi.logout());

export const getMe = (): Promise<SessionInfo> => (IS_MOCK ? mockApi.me() : httpApi.me());

export const listDevices = (): Promise<DeviceItem[]> =>
  IS_MOCK ? mockApi.listDevices() : httpApi.listDevices();

export const getLiveStream = (deviceId: string, quality: LiveQuality): Promise<LiveResponse> =>
  IS_MOCK ? mockApi.live(deviceId, quality) : httpApi.live(deviceId, quality);

export const sendCommand = (deviceId: string, command: CameraCommand): Promise<CommandOkResponse> =>
  IS_MOCK ? mockApi.command(deviceId, command) : httpApi.command(deviceId, command);

export const getPlaybackRecords = (deviceId: string): Promise<PlaybackRecordsResponse> =>
  IS_MOCK ? mockApi.playbackRecords(deviceId) : httpApi.playbackRecords(deviceId);

export const getPlaybackStream = (deviceId: string, startTime: number): Promise<PlaybackStreamResponse> =>
  IS_MOCK ? mockApi.playbackStream(deviceId, startTime) : httpApi.playbackStream(deviceId, startTime);

export const getWebdavStatus = (): Promise<WebdavStatusResponse> =>
  IS_MOCK ? mockApi.webdavStatus() : httpApi.webdavStatus();

export const testWebdav = (config: WebdavConfigInput): Promise<{ ok: true; message?: string }> =>
  IS_MOCK ? mockApi.testWebdav(config) : httpApi.testWebdav(config);

export const savePlaybackToWebdav = (
  deviceId: string,
  startTime: number,
  duration: number,
  webdav: WebdavConfigInput,
): Promise<WebdavSaveResponse> =>
  IS_MOCK
    ? mockApi.savePlaybackToWebdav(deviceId, startTime, duration, webdav)
    : httpApi.savePlaybackToWebdav(deviceId, startTime, duration, webdav);

export const getSambaStatus = (): Promise<SambaStatusResponse> =>
  IS_MOCK ? mockApi.sambaStatus() : httpApi.sambaStatus();

export const testSamba = (config: SambaConfigInput): Promise<{ ok: true; message?: string }> =>
  IS_MOCK ? mockApi.testSamba(config) : httpApi.testSamba(config);

export const savePlaybackToSamba = (
  deviceId: string,
  startTime: number,
  duration: number,
  samba: SambaConfigInput,
): Promise<SambaSaveResponse> =>
  IS_MOCK
    ? mockApi.savePlaybackToSamba(deviceId, startTime, duration, samba)
    : httpApi.savePlaybackToSamba(deviceId, startTime, duration, samba);
