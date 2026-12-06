/**
 * Client for the official Simshine cloud API (`https://hmbaby.simshine.cn/`).
 *
 * Only this module ever sees upstream credentials. Every response is checked for a rotated
 * `token` header, and every browser-facing device object is rebuilt from a strict whitelist so
 * that `deviceSecrect`, raw p2p tickets and other internal fields cannot leak.
 */
import { randomUUID } from "node:crypto";

import { postBody, serializeParams } from "./crypto.js";
import type { Session } from "./session.js";
import type {
  CaptchaValidatePayload,
  CloudListResult,
  CloudMediaKind,
  DeviceItem,
  LoginResult,
  OnlineStatus,
  Protocol,
  SendSmsResult,
  UpstreamCredentials,
} from "./types.js";

export const UPSTREAM_ORIGIN = "https://hmbaby.simshine.cn";

const LOGIN_PATH = "user/api/auth/v1/v2/login";
const SEND_VERIFY_PATH = "user/sms/sendVerify";
const DEFAULT_CAPTCHA_ID = "128cd93a6b8d582e3d066acbad4cf6e5";
const SMS_TYPE_NEW_PHONE = "5";
const DEVICE_LIST_PATH = "bind/bind/getDeviceByUserId";
const P2P_INFO_PATH = "bind/bind/getScP2pInfo";
const DEVICE_STATUS_PATH = "bind/bind/getTencentDeviceStatus";
const BABY_EVENTS_PATH = "event/event/v2/getBabyEventsByDeviceId";
const MARVELLOUS_INFO_PATH = "event/marvellous/v6/getMarvellousInfo";

/** Device types that belong to the Tencent baby2/3/4 family (`ta/c.java:g()`). */
const TENCENT_DEVICE_TYPES = new Set(["9", "30", "31", "33", "34", "37", "38"]);

const APP_MODEL = "Android,WebGateway/1.0,14,3.4.2(193)";
/** Header values of the app's GET interceptor (same semantics as the `lang`/`phoneType` fields). */
const PHONE_TYPE = "0";
const LANGUAGE = "cn";
/** Default cloud page size when the browser omits one. */
const DEFAULT_CLOUD_PAGE_SIZE = 20;

type FetchFn = typeof fetch;
type JsonObject = Record<string, unknown>;

/** One parsed upstream answer shared by the POST ({@link UpstreamClient.call}) and GET paths. */
export interface UpstreamResponse {
  response: Response;
  body: Record<string, unknown>;
}

/**
 * Normalized cloud snapshot before the gateway mints an opaque `mediaId` for it. Server-side
 * only: `mediaUrl` (OSS) and `secretName` (prefix key) must never reach the browser.
 */
export interface RawCloudMedia {
  id: string;
  eventTime: string;
  mediaUrl: string;
  secretName: string;
  kind: CloudMediaKind;
}

/** One `getBabyEventsByDeviceId` entry. */
export interface RawCloudEvent extends RawCloudMedia {
  eventType: string;
}

/** One `getMarvellousInfo` entry; `thumbUrl` is the (usually encrypted) cover image. */
export interface RawCloudMoment extends RawCloudMedia {
  createTime: string;
  thumbUrl: string;
}

/** Thrown when an upstream call fails unexpectedly. Routes translate it into a 502. */
export class UpstreamError extends Error {
  override readonly name = "UpstreamError";
}

function formatFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const code = (cause as { code?: unknown }).code;
    const message = (cause as { message?: unknown }).message;
    const parts = [
      typeof code === "string" && code.length > 0 ? code : "",
      typeof message === "string" && message.length > 0 ? message : "",
    ].filter(Boolean);
    if (parts.length > 0) return `${error.message} (${parts.join(": ")})`;
  }
  return error.message;
}

/**
 * Upstream answered `500713`: the official session is gone and the browser must log in again.
 *
 * Carries the token version the request was sent with so routes can tell a genuinely-expired
 * session apart from a stale response that lost a concurrent token-rotation race.
 */
export class SessionExpiredError extends Error {
  override readonly name = "SessionExpiredError";
  readonly sessionSid: string;
  readonly sentTokenVersion: number;

  constructor(sessionSid: string, sentTokenVersion: number) {
    super("官方登录凭证已过期（500713）");
    this.sessionSid = sessionSid;
    this.sentTokenVersion = sentTokenVersion;
  }
}

export interface UpstreamClientOptions {
  fetchFn?: FetchFn;
  nowFn?: () => number;
  baseUrl?: string;
  /** Stable per-gateway-instance device UUID; generated once when omitted. */
  uniqueDevice?: string;
}

/**
 * One consistent device-list answer: the browser-safe whitelist plus the server-only control
 * keys (`deviceId -> deviceSecrect`). The key map must stay inside the gateway process.
 */
export interface DeviceListSnapshot {
  devices: DeviceItem[];
  deviceSecrets: ReadonlyMap<string, string>;
}

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function pickString(obj: JsonObject | null, ...keys: string[]): string {
  if (!obj) return "";
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function isSuccessFlag(value: unknown): boolean {
  return value === 1 || value === "1" || value === true;
}

/** True when the device payload already carried an explicit online flag. */
function explicitOnlineValue(raw: JsonObject): unknown {
  for (const key of ["online", "Online", "isOnline", "is_online", "onlineStatus", "online_status"]) {
    const value = raw[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/** Maps any upstream online representation to the browser tri-state. */
function toOnlineStatus(value: unknown): OnlineStatus {
  if (typeof value === "boolean") return value ? "online" : "offline";
  if (typeof value === "number") {
    if (value === 1) return "online";
    if (value === 0) return "offline";
    return "unknown";
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "online", "on"].includes(normalized)) return "online";
    if (["0", "false", "offline", "off"].includes(normalized)) return "offline";
    return "unknown";
  }
  return "unknown";
}

function isExplicitlyDisabled(value: unknown): boolean {
  if (value === false || value === 0) return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "0" || normalized === "false";
  }
  return false;
}

/** `DataBean.shareStatus` is 1 for a camera shared with this account. */
function isSharedDevice(raw: JsonObject): boolean {
  const value = raw.shareStatus ?? raw.share_status;
  return value === 1 || value === "1" || value === true || value === "true";
}

/**
 * Mirrors the APK's control gate: owning accounts keep control unconditionally, while a shared
 * camera is controllable unless `permissionControl` is explicitly `"0"`/`0`/`false`.
 * `DataBean.deviceSecrect` is never read here: only {@link UpstreamClient.getDevicesWithSecrets}
 * captures it into the server-only snapshot, never into the whitelist.
 */
function canControlDevice(raw: JsonObject): boolean {
  if (!isSharedDevice(raw)) return true;
  const permission = raw.permissionControl ?? raw.permission_control;
  if (permission === undefined || permission === null || permission === "") return true;
  return !isExplicitlyDisabled(permission);
}

/** True when either success/code field carries the Simshine SMS-verification error. */
function isSmsVerificationRequired(body: JsonObject): boolean {
  return (
    String(body.is_success ?? "") === "500616" ||
    String(body.code ?? "") === "500616" ||
    String(asObject(body.data)?.code ?? "") === "500616"
  );
}

/** True when any success/code field carries `code` (numeric or string). */
function hasBusinessCode(body: JsonObject, code: string): boolean {
  return (
    String(body.is_success ?? "") === code ||
    String(body.code ?? "") === code ||
    String(asObject(body.data)?.code ?? "") === code
  );
}

/** APK login business errors (`is_success`/`code`) and their user-facing messages. */
const LOGIN_ERROR_MESSAGES: ReadonlyArray<readonly [string, string]> = [
  ["500612", "该手机号尚未注册"],
  ["500613", "手机号或密码错误"],
  ["500614", "账号已被限制登录"],
  ["500615", "账号尚未激活"],
];

/**
 * True when either success/code field carries `500713` (session expired). Handles numeric and
 * string codes, including a parseable JSON body returned with a non-2xx HTTP status.
 */
function isSessionExpired(body: JsonObject): boolean {
  return (
    String(body.is_success ?? "") === "500713" ||
    String(body.code ?? "") === "500713" ||
    String(asObject(body.data)?.code ?? "") === "500713"
  );
}

function protocolOf(raw: JsonObject, p2pDeviceName: string, productId: string): Protocol {
  const deviceType = pickString(raw, "deviceType", "device_type", "type");
  const tutkId = pickString(raw, "tutkId", "tutk_id", "tutkUID", "tutk_uid");
  if ((p2pDeviceName.length > 0 && productId.length > 0) || TENCENT_DEVICE_TYPES.has(deviceType)) {
    return "tencent";
  }
  if (tutkId.length > 0) return "tutk";
  return "unknown";
}

/**
 * Rebuilds one raw upstream device into the browser whitelist. Deliberately whitelists fields
 * instead of spreading the raw object, so unknown secret fields can never escape.
 */
export function toDeviceItem(raw: JsonObject): DeviceItem | null {
  const deviceId = pickString(raw, "deviceId", "device_id", "id");
  if (deviceId.length === 0) return null;

  const p2pDeviceName = pickString(
    raw,
    "p2pDeviceName",
    "p2p_device_name",
    "p2pName",
    "p2p_name",
    "deviceP2pName",
  );
  const productId = pickString(raw, "productId", "product_id");
  const deviceName =
    pickString(raw, "deviceName", "device_name", "name") || p2pDeviceName || deviceId;
  const deviceType = pickString(raw, "deviceType", "device_type", "type");
  const protocol = protocolOf(raw, p2pDeviceName, productId);
  const rawOnline = explicitOnlineValue(raw);
  // Tencent devices without an explicit flag are resolved by the status fan-out below; TUTK and
  // unknown protocols have no status endpoint, so they stay `unknown` with `online: false`.
  const onlineStatus = rawOnline === undefined ? "unknown" : toOnlineStatus(rawOnline);

  return {
    deviceId,
    deviceName,
    p2pDeviceName,
    online: onlineStatus === "online",
    onlineStatus,
    deviceType,
    productId,
    protocol,
    canControl: canControlDevice(raw),
  };
}

/** Extracts the raw array from the several shapes the API has used (`data`, `data.list`, ...). */
function extractDeviceArray(body: JsonObject): unknown[] {
  const data = body.data;
  if (Array.isArray(data)) return data;
  const obj = asObject(data);
  if (!obj) return [];
  for (const key of ["list", "devices", "records", "rows"]) {
    const value = obj[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

/**
 * Parses Simshine's wrapped Tencent Cloud JSON string payloads (`n.java:61,102`).
 *
 * The backend embeds Tencent Cloud responses inside `body.data` as a JSON string (and sometimes
 * double-escaped with `"{...}"` inner objects, which the APK unescapes by stripping `\` and
 * unquoting `"{` / `}"`). Returns a plain object when parseable, or `null` otherwise.
 */
function parseWrappedTencentJson(value: unknown): JsonObject | null {
  const direct = asObject(value);
  if (direct) return direct;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return null;

  try {
    const parsed = asObject(JSON.parse(trimmed));
    if (parsed) return parsed;
  } catch {
    // Fall through to the APK's literal unescape sequence (`n.java:61,102`).
  }

  try {
    const unescaped = trimmed
      .replaceAll("\\", "")
      .replaceAll('"{', "{")
      .replaceAll('}"', "}");
    return asObject(JSON.parse(unescaped));
  } catch {
    return null;
  }
}

function readXp2pInfo(body: JsonObject): string | undefined {
  const outer = parseWrappedTencentJson(body.data);
  if (!outer) return undefined;

  // Real Tencent Cloud `DescribeDeviceData` wraps `_sys_xp2p_info` inside `Data` (capital D,
  // often itself a JSON string) with `Value` (capital V): `P2PData.Data._sys_xp2p_info.Value`.
  const inner = parseWrappedTencentJson(outer.Data ?? outer.data);
  for (const container of [inner, outer]) {
    if (!container) continue;
    const sys = asObject(container._sys_xp2p_info);
    if (sys) {
      const value = asString(sys.Value ?? sys.value).trim();
      if (value.length > 0) return value;
    }
    const direct = asString(container.xp2pInfo ?? container.xp2p_info).trim();
    if (direct.length > 0) return direct;
  }
  return undefined;
}

/* ---------------------------------------------------------- cloud records */

function toInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/**
 * Normalizes an upstream timestamp into a string: epoch seconds (10 digits) or milliseconds
 * (13 digits) become ISO-8601; anything else is passed through trimmed.
 */
function normalizeCloudTime(value: unknown): string {
  const text = asString(value).trim();
  if (/^\d{10}$/.test(text)) return new Date(Number(text) * 1_000).toISOString();
  if (/^\d{13}$/.test(text)) return new Date(Number(text)).toISOString();
  return text;
}

/** Image vs video from the item's explicit type field, then from the OSS object extension. */
function cloudMediaKind(raw: JsonObject, mediaUrl: string): CloudMediaKind {
  for (const key of ["mediaType", "media_type", "fileType", "file_type", "resourceType", "contentType"]) {
    const value = asString(raw[key]).trim().toLowerCase();
    if (!value) continue;
    if (value.includes("video") || value.includes("mp4") || value === "2") return "video";
    if (value.includes("image") || value.includes("pic") || value.includes("jpg") || value === "1") {
      return "image";
    }
  }
  try {
    const ext = new URL(mediaUrl).pathname.toLowerCase().split(".").pop() ?? "";
    if (["mp4", "m4v", "mov", "webm"].includes(ext)) return "video";
  } catch {
    // Not a parseable URL: fall through to the default.
  }
  return "image";
}

/** Whitelisted server-side view of one raw event/moment entry; `null` when it has no media. */
function toRawCloudMedia(raw: JsonObject): RawCloudMedia | null {
  const id = pickString(raw, "id", "eventId", "event_id", "momentId", "moment_id", "marvellousId");
  const mediaUrl = pickString(
    raw,
    "mediaUrl",
    "media_url",
    "videoUrl",
    "video_url",
    "imageUrl",
    "image_url",
    "imgUrl",
    "picUrl",
    "ossUrl",
    "url",
  );
  // Without a media object there is nothing the gateway could serve later.
  if (id.length === 0 || mediaUrl.length === 0) return null;
  return {
    id,
    eventTime: normalizeCloudTime(
      raw.eventTime ?? raw.event_time ?? raw.eventAt ?? raw.createTime ?? raw.create_time ?? raw.time,
    ),
    mediaUrl,
    secretName: pickString(raw, "secretName", "secret_name", "secretKey", "secret_key", "encryptKey"),
    kind: cloudMediaKind(raw, mediaUrl),
  };
}

function toPageResult<T>(items: T[], total: number, pageNum: number, pageSize: number): CloudListResult<T> {
  return {
    items,
    total,
    pageNum,
    pageSize,
    hasMore: pageNum * pageSize < total,
  };
}

/** Picks the first array field among `keys`; empty array when none is an array. */
function firstArray(obj: JsonObject | null, keys: string[]): unknown[] {
  if (!obj) return [];
  for (const key of keys) {
    const value = obj[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

const MOMENT_LIST_KEYS = ["marvellousList", "marvellous_list", "list", "records", "rows", "items"];

export class UpstreamClient {
  private readonly fetchFn: FetchFn;
  private readonly nowFn: () => number;
  private readonly baseUrl: string;
  readonly uniqueDevice: string;

  constructor(options: UpstreamClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? Date.now;
    this.baseUrl = (options.baseUrl ?? UPSTREAM_ORIGIN).endsWith("/")
      ? (options.baseUrl ?? UPSTREAM_ORIGIN)
      : `${options.baseUrl ?? UPSTREAM_ORIGIN}/`;
    this.uniqueDevice = options.uniqueDevice ?? randomUUID();
  }

  /**
   * Performs the request, retrying once on a network error when asked (the app's OkHttp retry).
   * Both the POST and GET paths go through here so timeouts/connection resets behave alike.
   */
  private async fetchWithRetry(
    url: URL,
    init: RequestInit,
    retryOnNetworkError: boolean,
  ): Promise<Response> {
    const maxAttempts = retryOnNetworkError ? 2 : 1;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await this.fetchFn(url, init);
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          await new Promise(resolve => setTimeout(resolve, 150));
        }
      }
    }
    throw new UpstreamError(`官方服务不可达：${formatFetchError(lastError)}`);
  }

  /**
   * Shared tail of {@link call} and {@link callGet}: parses the JSON body, honours a `500713`
   * expiry before anything else and then applies the version-guarded token rotation.
   *
   * `sentTokenVersion` is the session's {@link Session.tokenVersion} observed *before* the
   * request went out (never re-read here: a response that started against an older version is
   * stale and must not overwrite a token rotated by a newer in-flight response).
   */
  private async parseResponse(
    response: Response,
    session: Session | undefined,
    sentTokenVersion: number,
  ): Promise<UpstreamResponse> {
    const text = await response.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    const parsedBody = asObject(parsed) ?? {};

    // Expiry takes precedence over rotation: a `500713` response must never refresh the token.
    if (session && isSessionExpired(parsedBody)) {
      throw new SessionExpiredError(session.sid, sentTokenVersion);
    }

    // Every authenticated response may rotate the token; keep it only in this process. The
    // version guard makes late, earlier-started responses lose the race instead of clobbering
    // a newer token.
    session?.updateToken(response.headers.get("token"), sentTokenVersion);

    return { response, body: parsedBody };
  }

  /**
   * Sends one encrypted form request. The `data` field is exactly what OkHttp's `FormBody`
   * would produce: `data=${encodeURIComponent(postBody(...))}`.
   */
  private async call(
    path: string,
    params: Record<string, string>,
    mode: 1 | 2,
    session?: Session,
    retryOnNetworkError = false,
  ): Promise<UpstreamResponse> {
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      // Matches `com/simshine/baselib/net/d.java:70-80` — sent unconditionally on every request
      // (including pre-login endpoints like `user/sms/sendVerify`, which require `lang`/`appType`).
      token: session ? session.token : "",
      secret: session ? session.userId : "",
      lang: "cn",
      appType: "1",
      ua: "0",
      version: "3.4.2",
    };

    const data = postBody(serializeParams(params), mode, Math.floor(this.nowFn() / 1_000));
    const body = new URLSearchParams({ data }).toString();
    // Capture the version BEFORE the request goes out: a response may only rotate the token if
    // no newer response already did so while this one was in flight.
    const sentTokenVersion = session ? session.tokenVersion : 0;

    const response = await this.fetchWithRetry(new URL(path, this.baseUrl), {
      method: "POST",
      headers,
      body,
    }, retryOnNetworkError);
    return this.parseResponse(response, session, sentTokenVersion);
  }

  /**
   * Sends one authenticated GET (the app's header interceptor for `@GET` endpoints): the six
   * common headers, no form body, `query` as the URL query string. The response goes through the
   * exact same `500713` check and version-guarded token rotation as {@link call}.
   */
  async callGet(
    path: string,
    query: Record<string, string>,
    session: Session,
    retryOnNetworkError = true,
  ): Promise<UpstreamResponse> {
    const headers: Record<string, string> = {
      uniqueDevice: session.uniqueDevice,
      phoneType: PHONE_TYPE,
      appModel: APP_MODEL,
      token: session.token,
      uid: session.userId,
      language: LANGUAGE,
    };
    const url = new URL(path, this.baseUrl);
    url.search = new URLSearchParams(query).toString();
    const sentTokenVersion = session.tokenVersion;

    const response = await this.fetchWithRetry(url, { method: "GET", headers }, retryOnNetworkError);
    return this.parseResponse(response, session, sentTokenVersion);
  }

  /** `user/api/auth/v1/v2/login` (mode 1). Optional `code` supplies the 6-digit SMS code. */
  async login(phone: string, pwd: string, code?: string): Promise<LoginResult> {
    const cleanPhone = phone.trim();
    const cleanPwd = pwd.trim();
    const cleanCode = code?.trim() ?? "";

    const params: Record<string, string> = {
      phone: cleanPhone,
      pwd: cleanPwd,
      phoneType: "0",
      channel: "oss",
      model: APP_MODEL,
      uniqueDevice: this.uniqueDevice,
    };
    if (cleanCode.length > 0) {
      params.code = cleanCode;
    }

    let result: { response: Response; body: JsonObject };
    try {
      result = await this.call(LOGIN_PATH, params, 1);
    } catch (error) {
      return {
        ok: false,
        reason: "invalid_credentials",
        message: error instanceof Error ? error.message : "登录失败",
      };
    }

    const { response, body } = result;
    const success = response.status === 200 && isSuccessFlag(body.is_success);

    if (!success) {
      if (isSmsVerificationRequired(body)) {
        return {
          ok: false,
          reason: "sms_verification_required",
          message: pickString(body, "msg", "message") || "需要短信验证",
        };
      }
      for (const [code, message] of LOGIN_ERROR_MESSAGES) {
        if (hasBusinessCode(body, code)) {
          return { ok: false, reason: "invalid_credentials", message };
        }
      }
      if (hasBusinessCode(body, "509698")) {
        return {
          ok: false,
          reason: "invalid_credentials",
          message: pickString(body, "msg", "message") || "登录失败",
        };
      }
      return {
        ok: false,
        reason: "invalid_credentials",
        message: pickString(body, "msg", "message") || "登录失败",
      };
    }

    const data = asObject(body.data);
    const token = (response.headers.get("token") ?? "").trim() || pickString(data, "token");
    const credentials: UpstreamCredentials = {
      token,
      userId: pickString(data, "userId", "user_id", "uid"),
      phone: cleanPhone,
      // `userName` is the real login display name (`LoginDataBean.userName`); nickname/phone are
      // only older fallbacks.
      displayName: pickString(data, "userName", "nickname", "nickName", "phone") || cleanPhone,
      uniqueDevice: this.uniqueDevice,
    };
    // Never create a session that cannot authenticate upstream.
    if (credentials.token.length === 0 || credentials.userId.length === 0) {
      return {
        ok: false,
        reason: "invalid_credentials",
        message: pickString(body, "msg", "message") || "登录响应缺少凭证",
      };
    }
    return { ok: true, credentials };
  }

  /** `user/sms/sendVerify` (mode 1, `CaptchaType.NEW_PHONE = 5`). */
  async sendSmsVerify(phone: string, captcha: CaptchaValidatePayload): Promise<SendSmsResult> {
    const cleanPhone = phone.trim();
    const captchaId = captcha.captchaId?.trim() || DEFAULT_CAPTCHA_ID;

    let result: { response: Response; body: JsonObject };
    try {
      result = await this.call(
        SEND_VERIFY_PATH,
        {
          lotNumber: captcha.lotNumber,
          captchaId,
          captchaOutput: captcha.captchaOutput,
          passToken: captcha.passToken,
          genTime: captcha.genTime,
          phone: cleanPhone,
          type: SMS_TYPE_NEW_PHONE,
        },
        1,
      );
    } catch (error) {
      return {
        ok: false,
        reason: "sms_send_failed",
        message: error instanceof Error ? error.message : "发送验证码失败",
      };
    }

    const { response, body } = result;
    if (response.status === 200 && isSuccessFlag(body.is_success)) {
      return { ok: true };
    }
    const detail = pickString(body, "msg", "message") || "短信验证码发送失败，请重试";
    const codeTag = body.is_success !== undefined ? ` (code=${String(body.is_success)})` : "";
    console.warn(`[upstream] sendSmsVerify failed: HTTP ${response.status}`, JSON.stringify(body));
    return {
      ok: false,
      reason: "sms_send_failed",
      message: `${detail}${codeTag}`,
    };
  }

  /**
   * `bind/bind/getDeviceByUserId` (mode 2) as one consistent snapshot.
   *
   * `devices` is rebuilt through the strict browser whitelist; `deviceSecrets` holds each valid
   * entry's control key (`deviceSecrect`) keyed by `deviceId` for server-side use only. Both come
   * from the same upstream answer, so a caller can apply them together atomically. The session
   * is read (token, userId) but never mutated here.
   */
  async getDevicesWithSecrets(session: Session): Promise<DeviceListSnapshot> {
    const { response, body } = await this.call(
      DEVICE_LIST_PATH,
      { userId: session.userId },
      2,
      session,
      true,
    );
    if (response.status !== 200) {
      throw new UpstreamError(`获取设备列表失败（HTTP ${response.status}）`);
    }
    if (!isSuccessFlag(body.is_success)) {
      throw new UpstreamError(pickString(body, "msg", "message") || "获取设备列表失败");
    }

    const devices: DeviceItem[] = [];
    const deviceSecrets = new Map<string, string>();
    const entries: Array<{ device: DeviceItem; raw: JsonObject }> = [];
    for (const entry of extractDeviceArray(body)) {
      const raw = asObject(entry);
      if (!raw) continue;
      const device = toDeviceItem(raw);
      if (!device) continue;
      devices.push(device);
      entries.push({ device, raw });
      // The control key travels only in this server-side map, never on the whitelisted item.
      const secret = pickString(raw, "deviceSecrect", "device_secrect", "deviceSecret", "device_secret");
      if (secret.length > 0) deviceSecrets.set(device.deviceId, secret);
    }

    // Some responses omit `online`; ask the Tencent status endpoint for those devices only.
    await Promise.all(
      entries.map(async ({ device, raw }) => {
        if (device.protocol !== "tencent" || explicitOnlineValue(raw) !== undefined) return;
        try {
          device.onlineStatus = await this.getTencentDeviceOnlineStatus(session, device);
          device.online = device.onlineStatus === "online";
        } catch (error) {
          // A 500713 during the status fan-out invalidates the whole session; never downgrade
          // it to `online = false` (which would silently hide the expiry).
          if (error instanceof SessionExpiredError) throw error;
          device.online = false;
          device.onlineStatus = "unknown";
        }
      }),
    );

    return { devices, deviceSecrets };
  }

  /** Whitelisted device list; see {@link getDevicesWithSecrets} for the secret-bearing snapshot. */
  async getDevices(session: Session): Promise<DeviceItem[]> {
    return (await this.getDevicesWithSecrets(session)).devices;
  }

  /** `bind/bind/getScP2pInfo` (mode 2) -> the short-lived XP2P ticket. */
  async getP2pInfo(session: Session, device: DeviceItem): Promise<string | undefined> {
    const { response, body } = await this.call(
      P2P_INFO_PATH,
      {
        deviceName: device.p2pDeviceName,
        productId: device.productId,
        secret: session.userId,
      },
      2,
      session,
      true,
    );
    if (!isSuccessFlag(body.is_success)) {
      // Preserve the upstream business message instead of turning every failure into a generic
      // "missing ticket" 422.
      const fallback =
        response.status === 200
          ? "获取 XP2P 票据失败"
          : `获取 XP2P 票据失败（HTTP ${response.status}）`;
      throw new UpstreamError(pickString(body, "msg", "message") || fallback);
    }
    if (response.status !== 200) {
      throw new UpstreamError(`获取 XP2P 票据失败（HTTP ${response.status}）`);
    }
    return readXp2pInfo(body);
  }

  /**
   * `bind/bind/getTencentDeviceStatus` (mode 2) -> tri-state online status.
   *
   * `unknown` covers a failed/unsuccessful status request and a successful response without an
   * explicit `Online` value; only that state lets {@link DeviceItem.onlineStatus} stay honest.
   */
  async getTencentDeviceOnlineStatus(session: Session, device: DeviceItem): Promise<OnlineStatus> {
    const { response, body } = await this.call(
      DEVICE_STATUS_PATH,
      { deviceName: device.p2pDeviceName, productId: device.productId },
      2,
      session,
      true,
    );
    if (response.status !== 200 || !isSuccessFlag(body.is_success)) return "unknown";
    const data = body.data;
    // Real backend returns `TencentDeviceData` as a JSON string inside `body.data`, with PascalCase
    // `Online: 1 | 0` (`n.java:97-111`, `TencentDeviceData.java:13`).
    const obj = parseWrappedTencentJson(data);
    if (obj) {
      const value = obj.Online ?? obj.online ?? obj.isOnline ?? obj.status;
      return value === undefined || value === null ? "unknown" : toOnlineStatus(value);
    }
    if (typeof data === "boolean" || typeof data === "number" || typeof data === "string") {
      return toOnlineStatus(data);
    }
    return "unknown";
  }

  /** Boolean compatibility adapter over {@link getTencentDeviceOnlineStatus}. */
  async getTencentDeviceStatus(session: Session, device: DeviceItem): Promise<boolean> {
    return (await this.getTencentDeviceOnlineStatus(session, device)) === "online";
  }

  /* -------------------------------------------------------------- cloud */

  /** `HTTP 200` + `is_success` flag, else {@link UpstreamError} with the upstream message. */
  private assertCloudOk(response: Response, body: JsonObject, what: string): void {
    if (response.status !== 200) {
      throw new UpstreamError(`${what}（HTTP ${response.status}）`);
    }
    if (!isSuccessFlag(body.is_success)) {
      throw new UpstreamError(pickString(body, "msg", "message") || what);
    }
  }

  /**
   * `event/event/v2/getBabyEventsByDeviceId` (POST, mode 2): the device's cloud event log for
   * one day (`findDate`, `YYYY-MM-DD`; empty = latest). Entries without media are skipped.
   */
  async getBabyEventsByDeviceId(
    session: Session,
    device: DeviceItem,
    opts: { findDate?: string; pageNum?: number; pageSize?: number } = {},
  ): Promise<CloudListResult<RawCloudEvent>> {
    const pageNum = opts.pageNum ?? 1;
    const pageSize = opts.pageSize ?? DEFAULT_CLOUD_PAGE_SIZE;
    const { response, body } = await this.call(
      BABY_EVENTS_PATH,
      {
        deviceId: device.deviceId,
        findDate: opts.findDate ?? "",
        deviceType: device.deviceType || "30",
        pageNum: String(pageNum),
        pageSize: String(pageSize),
      },
      2,
      session,
      true,
    );
    this.assertCloudOk(response, body, "获取云端事件失败");

    // `body.data = { data: [...EventBean], total, pageNum, ... }`.
    const data = asObject(body.data);
    const entries = Array.isArray(data?.data) ? (data.data as unknown[]) : [];
    const items: RawCloudEvent[] = [];
    for (const entry of entries) {
      const raw = asObject(entry);
      if (!raw) continue;
      const media = toRawCloudMedia(raw);
      if (!media) continue;
      items.push({ ...media, eventType: pickString(raw, "eventType", "event_type", "type") });
    }
    return toPageResult(
      items,
      toInt(data?.total) ?? items.length,
      pageNum,
      pageSize,
    );
  }

  /**
   * `event/marvellous/v6/getMarvellousInfo` (GET with the six signed auth headers): the
   * auto-generated moments ("精彩瞬间"). The backend has served `body.data.data` as a nested
   * `{ marvellousList | list: [...] }` object and as a flat array; both are accepted.
   */
  async getMarvellousInfo(
    session: Session,
    device: DeviceItem,
    opts: { pageNum?: number; pageSize?: number; dataType?: number } = {},
  ): Promise<CloudListResult<RawCloudMoment>> {
    const pageNum = opts.pageNum ?? 1;
    const pageSize = opts.pageSize ?? DEFAULT_CLOUD_PAGE_SIZE;
    const { response, body } = await this.callGet(
      MARVELLOUS_INFO_PATH,
      {
        dataType: String(opts.dataType ?? 0),
        deviceId: device.deviceId,
        likeType: "0",
        pageNum: String(pageNum),
        pageSize: String(pageSize),
        sourceType: "0",
        userId: session.userId,
      },
      session,
    );
    this.assertCloudOk(response, body, "获取精彩瞬间失败");

    const data = asObject(body.data);
    let entries: unknown[] = [];
    if (Array.isArray(body.data)) {
      entries = body.data;
    } else if (data) {
      const inner = data.data;
      if (Array.isArray(inner)) {
        entries = inner;
      } else if (asObject(inner)) {
        entries = firstArray(asObject(inner), MOMENT_LIST_KEYS);
      } else {
        entries = firstArray(data, MOMENT_LIST_KEYS);
      }
    }
    const total =
      toInt(data?.total) ?? toInt(asObject(data?.data)?.total) ?? entries.length;

    const items: RawCloudMoment[] = [];
    for (const entry of entries) {
      const raw = asObject(entry);
      if (!raw) continue;
      const media = toRawCloudMedia(raw);
      if (!media) continue;
      items.push({
        ...media,
        createTime: normalizeCloudTime(raw.createTime ?? raw.create_time ?? raw.eventTime),
        thumbUrl: pickString(raw, "thumbUrl", "thumb_url", "coverUrl", "cover_url", "imgUrl", "picUrl"),
      });
    }
    return toPageResult(items, total, pageNum, pageSize);
  }
}
