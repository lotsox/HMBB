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
import { Readable } from "node:stream";

import { buildXp2pLiveUrl, type QualityLevel } from "./commands.js";
import type { DeviceItem, PlaybackGrant } from "./types.js";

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
