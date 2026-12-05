/**
 * Loopback relay integration.
 *
 * The Android XP2P bridge runs on the same machine (`RELAY_ORIGIN`, default
 * `http://127.0.0.1:19001`) and is the only component that talks to the camera. The gateway
 * hands it the short-lived `xp2pInfo` ticket over loopback and streams the resulting FLV bytes
 * straight back to the browser. Control commands take the same loopback path and come back as
 * `{ ok: true, response }` carrying the raw device answer, which is classified into a
 * {@link RelayCommandOutcome}.
 */
import { Readable, Transform, type TransformCallback } from "node:stream";

import { buildXp2pLiveUrl, buildXp2pPlaybackUrl, type QualityLevel } from "./commands.js";
import type {
  DeviceItem,
  PlaybackEvent,
  PlaybackGrant,
  PlaybackRecordsResult,
  PlaybackSegment,
} from "./types.js";

export const DEFAULT_RELAY_ORIGIN = "http://127.0.0.1:19001";

type FetchFn = typeof fetch;

/** Thrown when the local relay is offline or answers with an error. */
export class RelayError extends Error {
  override readonly name = "RelayError";
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

function joinRelay(relayOrigin: string, path: string): string {
  return `${relayOrigin.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export interface RelayLiveRequest {
  deviceId: string;
  productId: string;
  p2pDeviceName: string;
  xp2pInfo: string;
  quality: QualityLevel;
}

/**
 * `/live?productId=...&deviceName=...&xp2pInfo=...&streamPath=...`
 *
 * This URL is only ever requested over loopback; the ticket therefore stays on the machine.
 */
export function buildRelayLiveUrl(relayOrigin: string, request: RelayLiveRequest): URL {
  const url = new URL(joinRelay(relayOrigin, "live"));
  url.searchParams.set("productId", request.productId);
  url.searchParams.set("deviceName", request.p2pDeviceName);
  url.searchParams.set("xp2pInfo", request.xp2pInfo);
  url.searchParams.set("streamPath", buildXp2pLiveUrl(request.deviceId, request.quality));
  return url;
}

/** Opens the FLV stream from the relay. Throws {@link RelayError} when it is unavailable. */
export async function fetchRelayLive(
  fetchFn: FetchFn,
  relayOrigin: string,
  grant: PlaybackGrant,
  signal: AbortSignal,
): Promise<Response> {
  const url = buildRelayLiveUrl(relayOrigin, {
    deviceId: grant.deviceId,
    productId: grant.productId,
    p2pDeviceName: grant.p2pDeviceName,
    xp2pInfo: grant.xp2pInfo,
    quality: grant.quality,
  });

  try {
    const response = await fetchFn(url, { signal, headers: { Accept: "video/x-flv,*/*" } });
    if (!response.ok || !response.body) {
      throw new RelayError(`本地中继未就绪（HTTP ${response.status}）`, response.status);
    }
    return response;
  } catch (error) {
    if (error instanceof RelayError) throw error;
    if (signal.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new RelayError(`无法连接本地视频中继：${detail}`);
  }
}

/** Converts the fetch body to a Node readable stream that Fastify can pipe downstream. */
export function toNodeReadable(response: Response): Readable {
  if (!response.body) throw new RelayError("本地中继返回了空视频流");
  return Readable.fromWeb(response.body);
}

export interface RelayCommandRequest {
  productId: string;
  p2pDeviceName: string;
  xp2pInfo: string;
  /** Device-keyed encrypted `action=user_define&...` payload. */
  cmdPayload: string;
  /** Plaintext command that produced `cmdPayload` (APK `sendMsg`), for relay-side diagnostics. */
  rawCommand: string;
}

/**
 * What became of one relayed command.
 *
 * - `confirmed`: the device answered with a recognisable acknowledgement / telemetry snapshot.
 * - `pending`:   relayed, but the device answer was empty or not interpretable (not an error).
 * - `rejected`:  the device explicitly refused the command.
 * - `timeout`:   the relay gave up waiting for the device (HTTP 504).
 * - `unavailable`: the relay could not be reached or did not answer with its own envelope.
 */
export type RelayCommandOutcome =
  | { status: "confirmed"; deviceResponse: string }
  | { status: "pending" }
  | { status: "rejected" }
  | { status: "timeout" }
  | { status: "unavailable" };

export type DeviceResponseClass = "confirmed" | "pending" | "rejected";

/** Plain-text device answers that are explicit refusals. */
const PLAIN_REJECTION = /^(fail|failed|error|err|invalid|denied|unauthorized|rejected)\b/i;
/** Plain-text device answers that are explicit acknowledgements. */
const PLAIN_CONFIRMATION = /^(ok|success|0|true)$/i;
/** `status`/`result` string values that mean refusal / success respectively. */
const RESULT_REJECTION = /^(fail|failed|error|err|invalid|denied|unauthorized|rejected)$/i;
const RESULT_CONFIRMATION = /^(ok|success)$/i;

/**
 * Keys the baby2 firmware reports back in its `Baby2Data` telemetry/settings snapshot after a
 * control command. Seeing any of them means the device processed the command and answered with
 * its state, which is as good as an explicit `ok`.
 */
const BABY2_DATA_KEYS: ReadonlySet<string> = new Set([
  "fh",
  "fv",
  "led",
  "ptz_track",
  "force_rgb",
  "cry_detect_sense",
  "sleep_tracking",
  "disable_logo_disp",
  "volume",
  "temp",
  "humi",
  "rssi",
  "version",
  "music0",
  "music1",
  "devicename",
  "nightvision",
  "ir",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Classifies the raw device answer forwarded by the relay (`{ ok: true, response }`).
 *
 * Explicit rejections always win over success-looking fields, because firmware often answers
 * `{"code": -1, "led": 1}` on a refused write. Anything unrecognised -- empty text, opaque text,
 * JSON arrays/scalars, objects without a known key -- is `pending`, never an error: the command
 * was delivered, we simply cannot vouch for the device's reaction.
 */
export function classifyDeviceResponse(rawResponse: string): DeviceResponseClass {
  const trimmed = rawResponse.trim();
  if (trimmed.length === 0) return "pending";
  if (PLAIN_REJECTION.test(trimmed)) return "rejected";
  if (PLAIN_CONFIRMATION.test(trimmed)) return "confirmed";
  if (!trimmed.startsWith("{")) return "pending";

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return "pending";
  }
  if (!isPlainObject(parsed)) return "pending";
  const obj: Record<string, unknown> = parsed;

  // Rejection first: a mixed payload that carries any failure marker is a refusal.
  if (obj.ok === false || obj.success === false) return "rejected";
  if (Boolean(obj.error)) return "rejected";
  for (const key of ["code", "ret", "errcode"]) {
    const value = obj[key];
    if (value === undefined || value === null || value === "") continue;
    const n = Number(value);
    if (Number.isFinite(n) && n !== 0 && n !== 200) return "rejected";
  }
  for (const key of ["status", "result"]) {
    const value = obj[key];
    if (typeof value === "string" && RESULT_REJECTION.test(value.trim())) return "rejected";
  }

  // Positive confirmation.
  if (Object.keys(obj).length === 0) return "pending";
  if (obj.ok === true || obj.success === true) return "confirmed";
  if (obj.code === 0 || obj.code === "0" || obj.ret === 0 || obj.ret === "0") return "confirmed";
  for (const key of ["status", "result"]) {
    const value = obj[key];
    if (typeof value === "string" && RESULT_CONFIRMATION.test(value.trim())) return "confirmed";
  }
  for (const key of Object.keys(obj)) {
    if (BABY2_DATA_KEYS.has(key.toLowerCase())) return "confirmed";
  }
  return "pending";
}

/**
 * `POST /command` on the loopback relay and classification of the device's answer.
 *
 * The relay envelope is strict: a 2xx body must be `{ ok: true, response: <string> }`. Anything
 * else (network failure, non-2xx, malformed JSON, a different envelope) is `unavailable`, so a
 * misbehaving relay can never be mistaken for a device acknowledgement. HTTP 504 maps to
 * `timeout`; `response` itself is classified by {@link classifyDeviceResponse}. Never throws.
 */
export async function sendRelayCommand(
  fetchFn: FetchFn,
  relayOrigin: string,
  request: RelayCommandRequest,
  signal?: AbortSignal,
): Promise<RelayCommandOutcome> {
  let response: Response;
  try {
    response = await fetchFn(joinRelay(relayOrigin, "command"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        productId: request.productId,
        deviceName: request.p2pDeviceName,
        xp2pInfo: request.xp2pInfo,
        cmdPayload: request.cmdPayload,
        rawCommand: request.rawCommand,
      }),
      signal,
    });
  } catch {
    return { status: "unavailable" };
  }

  if (response.status === 504) return { status: "timeout" };
  if (!response.ok) return { status: "unavailable" };

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { status: "unavailable" };
  }
  if (!isPlainObject(parsed) || parsed.ok !== true || typeof parsed.response !== "string") {
    return { status: "unavailable" };
  }
  const deviceResponse: string = parsed.response;

  switch (classifyDeviceResponse(deviceResponse)) {
    case "confirmed":
      return { status: "confirmed", deviceResponse };
    case "rejected":
      return { status: "rejected" };
    default:
      return { status: "pending" };
  }
}

/** Convenience adapter used by routes to map an owned device -> relay metadata. */
export function relayTargetFor(device: DeviceItem, xp2pInfo: string): {
  productId: string;
  p2pDeviceName: string;
  xp2pInfo: string;
} {
  return {
    productId: device.productId,
    p2pDeviceName: device.p2pDeviceName,
    xp2pInfo,
  };
}

export interface RelayTarget {
  productId: string;
  p2pDeviceName: string;
  xp2pInfo: string;
}

export function buildRelayRecordsUrl(relayOrigin: string, target: RelayTarget): URL {
  const url = new URL(joinRelay(relayOrigin, "records"));
  url.searchParams.set("productId", target.productId);
  url.searchParams.set("deviceName", target.p2pDeviceName);
  url.searchParams.set("xp2pInfo", target.xp2pInfo);
  return url;
}

export async function fetchRelayRecords(
  fetchFn: FetchFn,
  relayOrigin: string,
  target: RelayTarget,
  signal?: AbortSignal,
): Promise<PlaybackRecordsResult> {
  const url = buildRelayRecordsUrl(relayOrigin, target);
  let response: Response;
  try {
    response = await fetchFn(url, { signal, headers: { Accept: "application/json" } });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new RelayError("无法连接本地视频中继");
  }
  if (!response.ok) {
    throw new RelayError(`获取录像索引失败（HTTP ${response.status}）`, response.status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch {
    throw new RelayError("本地中继返回了无效的录像索引格式", 502);
  }
  if (
    !isPlainObject(parsed) ||
    parsed.ok !== true ||
    !Array.isArray(parsed.dates) ||
    !Array.isArray(parsed.segments) ||
    !Array.isArray(parsed.events)
  ) {
    throw new RelayError("本地中继返回了无效的录像索引格式", 502);
  }

  const dates = parsed.dates.filter((d): d is string => typeof d === "string");
  const segments: PlaybackSegment[] = [];
  for (const item of parsed.segments) {
    if (
      isPlainObject(item) &&
      typeof item.startTime === "number" &&
      typeof item.endTime === "number"
    ) {
      segments.push({ startTime: item.startTime, endTime: item.endTime });
    }
  }
  const events: PlaybackEvent[] = [];
  for (const item of parsed.events) {
    if (isPlainObject(item) && typeof item.timestamp === "number") {
      events.push({
        timestamp: item.timestamp,
        endTime: typeof item.endTime === "number" ? item.endTime : item.timestamp,
        eventType: typeof item.eventType === "string" ? item.eventType : "",
        duration: typeof item.duration === "number" ? item.duration : 0,
        details: typeof item.details === "string" ? item.details : "",
      });
    }
  }
  return {
    gmZone: typeof parsed.gmZone === "number" ? parsed.gmZone : 0,
    dates,
    segments,
    events,
    empty: Boolean(parsed.empty) || (segments.length === 0 && events.length === 0),
  };
}

export interface RelayPlaybackRequest extends RelayTarget {
  startTime: number;
}

export function buildRelayPlaybackUrl(relayOrigin: string, request: RelayPlaybackRequest): URL {
  const url = new URL(joinRelay(relayOrigin, "live"));
  url.searchParams.set("productId", request.productId);
  url.searchParams.set("deviceName", request.p2pDeviceName);
  url.searchParams.set("xp2pInfo", request.xp2pInfo);
  url.searchParams.set("streamPath", buildXp2pPlaybackUrl(request.startTime));
  return url;
}

export async function fetchRelayPlayback(
  fetchFn: FetchFn,
  relayOrigin: string,
  grant: PlaybackGrant,
  startTime: number,
  signal: AbortSignal,
): Promise<Response> {
  const url = buildRelayPlaybackUrl(relayOrigin, {
    productId: grant.productId,
    p2pDeviceName: grant.p2pDeviceName,
    xp2pInfo: grant.xp2pInfo,
    startTime,
  });

  try {
    const response = await fetchFn(url, { signal, headers: { Accept: "video/x-flv,*/*" } });
    if (!response.ok || !response.body) {
      throw new RelayError(`本地中继未就绪（HTTP ${response.status}）`, response.status);
    }
    return response;
  } catch (error) {
    if (error instanceof RelayError) throw error;
    if (signal.aborted) throw error;
    throw new RelayError("无法连接本地视频中继");
  }
}

export interface FlvDurationLimiterOptions {
  durationSec: number;
  maxBytes?: number;
  onLimitReached?: (reason: "duration" | "max_bytes") => void;
}

const DEFAULT_MAX_FLV_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_FLV_TAG_DATA_SIZE = 16 * 1024 * 1024;

/**
 * Pure-Node FLV tag-boundary duration & byte limiter.
 *
 * Honors FLV `DataOffset` (bytes 5..8), parses each 11-byte tag header + payload + 4-byte
 * `PreviousTagSize`, checks byte and duration budgets *before* emitting a full tag, and discards
 * any incomplete trailing tag on EOF so the downloaded `.flv` file is always cleanly framed.
 */
export function createFlvDurationLimiter(options: FlvDurationLimiterOptions): Transform {
  const durationMs = Math.max(1, options.durationSec) * 1_000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FLV_DOWNLOAD_BYTES;
  const onLimitReached = options.onLimitReached;

  let buf: Buffer = Buffer.alloc(0);
  let headerEmitted = false;
  let bytesWritten = 0;
  let firstMediaTsMs: number | null = null;
  let stopped = false;

  const stopCleanly = (stream: Transform, reason: "duration" | "max_bytes"): void => {
    if (stopped) return;
    stopped = true;
    buf = Buffer.alloc(0);
    onLimitReached?.(reason);
    stream.push(null);
  };

  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      if (stopped) {
        callback();
        return;
      }

      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);

      if (!headerEmitted) {
        if (buf.length < 9) {
          callback();
          return;
        }
        if (buf[0] !== 0x46 || buf[1] !== 0x4c || buf[2] !== 0x56) {
          callback(new Error("Invalid FLV header"));
          return;
        }
        const dataOffset = buf.readUInt32BE(5);
        if (dataOffset < 9 || dataOffset > 1024) {
          callback(new Error("Invalid FLV DataOffset"));
          return;
        }
        const prefixLen = dataOffset + 4; // FLV header + PreviousTagSize0
        if (buf.length < prefixLen) {
          callback();
          return;
        }
        if (prefixLen > maxBytes) {
          stopCleanly(this, "max_bytes");
          callback();
          return;
        }
        this.push(buf.subarray(0, prefixLen));
        bytesWritten += prefixLen;
        buf = buf.subarray(prefixLen);
        headerEmitted = true;
      }

      while (!stopped && buf.length >= 11) {
        const tagType = buf[0] as number;
        const dataSize = ((buf[1] as number) << 16) | ((buf[2] as number) << 8) | (buf[3] as number);
        if (dataSize > MAX_FLV_TAG_DATA_SIZE) {
          callback(new Error("FLV tag exceeds maximum size"));
          return;
        }
        const totalTagBytes = 11 + dataSize + 4;
        if (buf.length < totalTagBytes) break;

        const tsMs =
          ((((buf[7] as number) << 24) |
            ((buf[4] as number) << 16) |
            ((buf[5] as number) << 8) |
            (buf[6] as number)) >>>
            0);

        const isMediaTag = tagType === 8 || tagType === 9;
        if (isMediaTag && tsMs > 0) {
          if (firstMediaTsMs === null) {
            firstMediaTsMs = tsMs;
          } else {
            const elapsedMs = tsMs >= firstMediaTsMs ? tsMs - firstMediaTsMs : 0;
            if (elapsedMs >= durationMs) {
              stopCleanly(this, "duration");
              callback();
              return;
            }
          }
        }

        if (bytesWritten + totalTagBytes > maxBytes) {
          stopCleanly(this, "max_bytes");
          callback();
          return;
        }

        this.push(buf.subarray(0, totalTagBytes));
        bytesWritten += totalTagBytes;
        buf = buf.subarray(totalTagBytes);
      }

      callback();
    },
    flush(callback: TransformCallback) {
      // Discard any trailing incomplete tag so the saved FLV ends cleanly on a tag boundary.
      buf = Buffer.alloc(0);
      callback();
    },
  });
}
