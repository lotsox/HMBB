/**
 * Loopback relay integration.
 *
 * The Android XP2P bridge runs on the same machine (`RELAY_ORIGIN`, default
 * `http://127.0.0.1:19001`) and is the only component that talks to the camera. The gateway
 * hands it the short-lived `xp2pInfo` ticket over loopback and streams the resulting FLV bytes
 * straight back to the browser.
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

/** `POST /command` on the loopback relay. Returns `true` for any 2xx answer. */
export async function sendRelayCommand(
  fetchFn: FetchFn,
  relayOrigin: string,
  request: RelayCommandRequest,
  signal?: AbortSignal,
): Promise<boolean> {
  const response = await fetchFn(joinRelay(relayOrigin, "command"), {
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
  return response.ok;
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
