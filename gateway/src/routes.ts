/**
 * Browser-facing HTTP API.
 *
 * Contract: every response matches `web/src/types.ts`; credentials stay in {@link Session}.
 * The only browser state is the opaque HttpOnly `sid` cookie.
 */
import { createReadStream } from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  buildCommandMessage,
  buildXp2pCmdPayload,
  type CameraCommand,
  type PtzDirection,
  type QualityLevel,
} from "./commands.js";
import {
  CloudMediaError,
  type CachedCloudMedia,
  type CloudMediaRef,
  buildCloudMediaFilename,
  parseRangeHeader,
  secureCloudMediaFetch,
  uploadStreamToWebdav,
} from "./cloudMedia.js";
import {
  type RelayCommandOutcome,
  RelayError,
  createFlvDurationLimiter,
  fetchRelayLive,
  fetchRelayPlayback,
  fetchRelayRecords,
  relayTargetFor,
  sendRelayCommand,
  toNodeReadable,
} from "./media.js";
import type { Session, SessionStore } from "./session.js";
import { SessionExpiredError, UpstreamError, type UpstreamClient } from "./upstream.js";
import {
  QUALITY_LEVELS,
  SID_COOKIE,
  type CloudEventItem,
  type CloudListResult,
  type CloudMediaKind,
  type CloudMomentItem,
  type DeviceItem,
  type PlaybackGrant,
} from "./types.js";
import {
  type WebdavConfigInput,
  type WebdavEnvDefaults,
  WebdavError,
  readWebdavEnvDefaults,
  resolveWebdavConfig,
  sanitizePathSegment,
  testWebdavConnection,
  uploadFlvStreamToWebdav,
} from "./webdav.js";
import {
  type SambaConfigInput,
  type SambaEnvDefaults,
  SambaError,
  type SambaRunner,
  readSambaEnvDefaults,
  resolveSambaConfig,
  runSmbclient,
  sanitizeSambaSegment,
  testSambaConnection,
  uploadFlvStreamToSamba,
} from "./samba.js";

/** Playback grants are valid for one minute; the client re-requests before expiry. */
export const PLAYBACK_GRANT_TTL_MS = 60_000;
export const DEFAULT_LIVE_QUALITY: QualityLevel = "high";

export interface RouteDependencies {
  sessions: SessionStore;
  upstream: UpstreamClient;
  relayOrigin: string;
  fetchFn: typeof fetch;
  /** Cloud media (OSS) fetcher; defaults to the SSRF-guarded `secureCloudMediaFetch`. */
  mediaFetchFn?: typeof fetch;
  nowFn: () => number;
  webdavEnv?: WebdavEnvDefaults;
  sambaEnv?: SambaEnvDefaults;
  sambaRunner?: SambaRunner;
}

const UNAUTHORIZED = { ok: false as const, reason: "unauthorized" };

/** `Range`/`download` requests on cloud media share one download per `mediaId`; cap pages at 100. */
const MAX_CLOUD_PAGE_SIZE = 100;
const MEDIA_EXPIRED = {
  ok: false as const,
  reason: "media_expired" as const,
  message: "云端媒体索引已过期，请刷新列表",
};

function cookieSession(request: FastifyRequest, sessions: SessionStore): Session | null {
  return sessions.get(request.cookies?.[SID_COOKIE]);
}

function requireSession(
  request: FastifyRequest,
  reply: FastifyReply,
  sessions: SessionStore,
): Session | null {
  const session = cookieSession(request, sessions);
  if (!session) {
    void reply.code(401).send(UNAUTHORIZED);
    return null;
  }
  return session;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Translates an upstream `500713` into the browser contract.
 *
 * If the failing request was sent with a token version older than the session's current one, a
 * concurrent response already rotated the token: the session is still valid, so keep it and ask
 * the browser to retry. The status is **409**, never `401`: the browser logs out on any `401`,
 * which would end a perfectly healthy session. Otherwise the official session is genuinely gone:
 * destroy it server-side (so replaying the old `sid` can never work) and clear the cookie only
 * when it is the same one.
 */
export function handleSessionExpired(
  error: SessionExpiredError,
  session: Session,
  request: FastifyRequest,
  reply: FastifyReply,
  sessions: SessionStore,
): FastifyReply {
  if (error.sentTokenVersion < session.tokenVersion) {
    return reply.code(409).send({
      ok: false,
      reason: "retry_required",
      message: "登录凭证已更新，请重试",
    });
  }

  sessions.destroy(session.sid);
  if (request.cookies?.[SID_COOKIE] === session.sid) {
    reply.clearCookie(SID_COOKIE, { path: "/" });
  }
  return reply.code(401).send({
    ok: false,
    reason: "session_expired",
    message: "登录已过期，请重新登录",
  });
}

const PTZ_DIRECTIONS: ReadonlySet<string> = new Set<PtzDirection>(["UP", "DOWN", "LEFT", "RIGHT"]);

/** Runtime validation for the tagged union shared with the browser. */
export function isCameraCommand(value: unknown): value is CameraCommand {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "ptz":
      return typeof value.direction === "string" && PTZ_DIRECTIONS.has(value.direction);
    case "ptz_track":
      return value.mode === 0 || value.mode === 1 || value.mode === 2;
    case "night_vision":
      return typeof value.forceIr === "boolean";
    case "cry_sensitivity":
      return value.level === 0 || value.level === 1 || value.level === 2;
    case "sleep_tracking":
      return typeof value.enabled === "boolean";
    case "flip":
      return (
        (value.axis === "horizontal" || value.axis === "vertical") &&
        typeof value.enabled === "boolean"
      );
    case "watermark":
      return typeof value.disabled === "boolean";
    case "led":
      return typeof value.enabled === "boolean";
    case "playback_speed":
      return value.speed === 1 || value.speed === 2 || value.speed === 4;
    default:
      return false;
  }
}

function parseQuality(value: unknown): QualityLevel | "invalid" {
  if (value === undefined) return DEFAULT_LIVE_QUALITY;
  if (typeof value !== "string" || !QUALITY_LEVELS.includes(value as QualityLevel)) return "invalid";
  return value as QualityLevel;
}

function deviceOrForbidden(
  session: Session,
  deviceId: string,
  reply: FastifyReply,
): DeviceItem | null {
  const device = session.getDevice(deviceId);
  if (!device) {
    void reply.code(403).send({ ok: false, reason: "forbidden", message: "无权访问该设备" });
    return null;
  }
  return device;
}

/**
 * 401 for a request that resumed after an `await` onto a session destroyed meanwhile (logout,
 * or an upstream `500713` handled by another request). Its whitelist and grants are gone, so
 * continuing would authorize against nothing. The cookie is cleared only when it is that sid.
 */
function replySessionDestroyed(
  request: FastifyRequest,
  reply: FastifyReply,
  session: Session,
): FastifyReply {
  if (request.cookies?.[SID_COOKIE] === session.sid) {
    reply.clearCookie(SID_COOKIE, { path: "/" });
  }
  return reply.code(401).send({
    ok: false,
    reason: "session_expired",
    message: "登录已过期，请重新登录",
  });
}

/**
 * Cold-session guard: a browser may open `/api/devices/:id/live` or POST `/command` directly
 * after login (deep link / restored tab) without ever calling `GET /api/devices`. Fetch and cache
 * the whitelist first so `deviceOrForbidden` cannot reject an owned device.
 *
 * Returns `false` after already sending the response (expiry or upstream error).
 */
async function ensureDevicesLoaded(
  session: Session,
  upstream: UpstreamClient,
  request: FastifyRequest,
  reply: FastifyReply,
  sessions: SessionStore,
): Promise<boolean> {
  if (session.hasLoadedDevices) return true;
  try {
    const refreshSeq = session.beginDeviceRefresh();
    const snapshot = await upstream.getDevicesWithSecrets(session);
    session.cacheDevices(snapshot.devices, snapshot.deviceSecrets, refreshSeq);
  } catch (error) {
    if (error instanceof SessionExpiredError) {
      handleSessionExpired(error, session, request, reply, sessions);
      return false;
    }
    const message = error instanceof Error ? error.message : "获取设备列表失败";
    void reply.code(502).send({ ok: false, reason: "upstream_error", message });
    return false;
  }
  if (session.isDestroyed) {
    replySessionDestroyed(request, reply, session);
    return false;
  }
  return true;
}

export function registerRoutes(app: FastifyInstance, deps: RouteDependencies): void {
  const { sessions, upstream, relayOrigin, fetchFn, nowFn } = deps;
  const webdavEnv = deps.webdavEnv ?? readWebdavEnvDefaults();
  const sambaEnv = deps.sambaEnv ?? readSambaEnvDefaults();
  const sambaRunner = deps.sambaRunner ?? runSmbclient;
  const mediaFetchFn = deps.mediaFetchFn ?? secureCloudMediaFetch;

  /* ------------------------------------------------------------------ auth */

  app.post("/api/auth/login", async (request, reply) => {
    const body = request.body;
    const phone = isRecord(body) && typeof body.phone === "string" ? body.phone.trim() : "";
    const pwd = isRecord(body) && typeof body.pwd === "string" ? body.pwd : "";
    const code = isRecord(body) && typeof body.code === "string" ? body.code.trim() : "";

    if (phone.length === 0 || pwd.trim().length === 0) {
      return reply.code(400).send({
        ok: false,
        reason: "invalid_request",
        message: "手机号和密码不能为空",
      });
    }

    const result = await upstream.login(phone, pwd, code || undefined);
    if (!result.ok) {
      if (result.reason === "sms_verification_required") {
        return reply.code(403).send({
          ok: false,
          reason: "sms_verification_required",
          message: result.message,
        });
      }
      return reply.code(401).send({
        ok: false,
        reason: "invalid_credentials",
        message: result.message,
      });
    }

    // A fresh login supersedes any previous browser session (and kills its streams).
    sessions.destroy(request.cookies?.[SID_COOKIE]);
    const session = sessions.create(result.credentials);
    reply.setCookie(SID_COOKIE, session.sid, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
    });

    return reply.code(200).send({ ok: true, displayName: session.displayName });
  });

  app.post("/api/auth/send-sms", async (request, reply) => {
    const body = request.body;
    const phone = isRecord(body) && typeof body.phone === "string" ? body.phone.trim() : "";
    const rawCaptcha = isRecord(body) && isRecord(body.captcha) ? body.captcha : null;

    if (phone.length === 0 || !rawCaptcha) {
      return reply.code(400).send({
        ok: false,
        reason: "invalid_request",
        message: "缺少手机号或人机验证参数",
      });
    }

    const lotNumber =
      typeof rawCaptcha.lotNumber === "string"
        ? rawCaptcha.lotNumber
        : typeof rawCaptcha.lot_number === "string"
          ? rawCaptcha.lot_number
          : "";
    const captchaOutput =
      typeof rawCaptcha.captchaOutput === "string"
        ? rawCaptcha.captchaOutput
        : typeof rawCaptcha.captcha_output === "string"
          ? rawCaptcha.captcha_output
          : "";
    const passToken =
      typeof rawCaptcha.passToken === "string"
        ? rawCaptcha.passToken
        : typeof rawCaptcha.pass_token === "string"
          ? rawCaptcha.pass_token
          : "";
    const genTime =
      typeof rawCaptcha.genTime === "string"
        ? rawCaptcha.genTime
        : typeof rawCaptcha.gen_time === "string"
          ? rawCaptcha.gen_time
          : "";
    const captchaId =
      typeof rawCaptcha.captchaId === "string"
        ? rawCaptcha.captchaId
        : typeof rawCaptcha.captcha_id === "string"
          ? rawCaptcha.captcha_id
          : undefined;

    if (!lotNumber || !captchaOutput || !passToken || !genTime) {
      return reply.code(400).send({
        ok: false,
        reason: "invalid_request",
        message: "人机验证参数不完整，请重新完成滑动验证",
      });
    }

    const result = await upstream.sendSmsVerify(phone, {
      captchaId,
      lotNumber,
      captchaOutput,
      passToken,
      genTime,
    });

    if (!result.ok) {
      return reply.code(400).send({
        ok: false,
        reason: result.reason,
        message: result.message,
      });
    }

    return reply.code(200).send({ ok: true });
  });

  app.post("/api/auth/logout", async (request, reply) => {
    sessions.destroy(request.cookies?.[SID_COOKIE]);
    reply.clearCookie(SID_COOKIE, { path: "/" });
    return reply.code(204).send();
  });

  app.get("/api/auth/me", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;
    return reply.code(200).send({ ok: true, displayName: session.displayName });
  });

  /* --------------------------------------------------------------- devices */

  app.get("/api/devices", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;

    try {
      const refreshSeq = session.beginDeviceRefresh();
      const snapshot = await upstream.getDevicesWithSecrets(session);
      // Stale answers (an older refresh finishing late) are discarded inside the session.
      session.cacheDevices(snapshot.devices, snapshot.deviceSecrets, refreshSeq);
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        return handleSessionExpired(error, session, request, reply, sessions);
      }
      const message = error instanceof Error ? error.message : "获取设备列表失败";
      return reply.code(502).send({ ok: false, reason: "upstream_error", message });
    }
    if (session.isDestroyed) return replySessionDestroyed(request, reply, session);

    // Always the accepted snapshot, so overlapping refreshes can never show an older list. The
    // browser copies are whitelisted; the control keys stay in the session.
    return reply.code(200).send({ ok: true, devices: session.listDevices() });
  });

  /* ------------------------------------------------------------------ live */

  app.get<{ Params: { id: string }; Querystring: { quality?: unknown } }>(
    "/api/devices/:id/live",
    async (request, reply) => {
      const session = requireSession(request, reply, sessions);
      if (!session) return reply;

      if (!(await ensureDevicesLoaded(session, upstream, request, reply, sessions))) return reply;

      const device = deviceOrForbidden(session, request.params.id, reply);
      if (!device) return reply;

      if (device.protocol === "tutk") {
        return reply.code(200).send({ ok: true, mode: "tutk", reason: "protocol_unsupported" });
      }
      if (!device.online) {
        return reply.code(409).send({ ok: false, reason: "offline", message: "设备当前离线" });
      }
      if (device.p2pDeviceName.length === 0 || device.productId.length === 0) {
        return reply.code(422).send({
          ok: false,
          reason: "missing_fields",
          message: "设备缺少 P2P 参数",
        });
      }
      if (device.protocol !== "tencent") {
        return reply.code(422).send({
          ok: false,
          reason: "protocol_unsupported",
          message: "暂不支持该设备的直播协议",
        });
      }

      const quality = parseQuality(request.query?.quality);
      if (quality === "invalid") {
        return reply.code(400).send({
          ok: false,
          reason: "invalid_quality",
          message: "不支持的清晰度",
        });
      }

      let xp2pInfo: string | undefined;
      try {
        xp2pInfo = await upstream.getP2pInfo(session, device);
      } catch (error) {
        if (error instanceof SessionExpiredError) {
          return handleSessionExpired(error, session, request, reply, sessions);
        }
        const message = error instanceof Error ? error.message : "获取 XP2P 票据失败";
        return reply.code(502).send({ ok: false, reason: "upstream_error", message });
      }
      if (!xp2pInfo) {
        return reply.code(422).send({
          ok: false,
          reason: "missing_fields",
          message: "未获取到 XP2P 票据",
        });
      }

      const grant: PlaybackGrant = {
        deviceId: device.deviceId,
        xp2pInfo,
        productId: device.productId,
        p2pDeviceName: device.p2pDeviceName,
        quality,
        expiresAt: nowFn() + PLAYBACK_GRANT_TTL_MS,
      };
      const grantId = session.setGrant(grant);

      // Each tab gets its own opaque grant id, so two concurrent live views of the same camera
      // can never overwrite each other's quality/ticket.
      const streamUrl = `/live/${encodeURIComponent(device.deviceId)}.flv?grant=${encodeURIComponent(grantId)}&quality=${encodeURIComponent(grant.quality)}`;
      return reply.code(200).send({
        ok: true,
        mode: "tencent",
        streamUrl,
        expiresIn: PLAYBACK_GRANT_TTL_MS / 1_000,
      });
    },
  );

  app.get<{ Params: { deviceId: string }; Querystring: { grant?: unknown } }>(
    "/live/:deviceId.flv",
    async (request, reply) => {
      const session = requireSession(request, reply, sessions);
      if (!session) return reply;

      const deviceId = request.params.deviceId;
      const device = session.getDevice(deviceId);
      if (!device) {
        return reply.code(403).send({ ok: false, reason: "forbidden", message: "无权访问该设备" });
      }

      // A `?grant=` id is authoritative: it can only ever resolve to a grant minted for THIS
      // device, so a second tab's grant for the same device cannot be mistaken for this one.
      // Omitting it preserves the older single-tab behaviour (latest grant for the device).
      const rawGrantId = request.query?.grant;
      const grantId =
        typeof rawGrantId === "string" && rawGrantId.length > 0 ? rawGrantId : undefined;
      const grant = grantId
        ? session.getGrantById(grantId, deviceId)
        : session.getValidGrant(deviceId);
      if (!grant || grant.mode === "playback") {
        return reply.code(403).send({
          ok: false,
          reason: "grant_expired",
          message: "播放授权已过期，请重新获取直播地址",
        });
      }

      const controller = new AbortController();
      // `requireSession` looked the session up, but another request may have destroyed it
      // concurrently (logout / 500713) before this handler registers its stream. Never register an
      // orphaned stream on a dead session.
      if (session.isDestroyed) {
        controller.abort();
        if (request.cookies?.[SID_COOKIE] === session.sid) {
          reply.clearCookie(SID_COOKIE, { path: "/" });
        }
        return reply.code(401).send({
          ok: false,
          reason: "session_expired",
          message: "登录已过期，请重新登录",
        });
      }

      const unregister = session.registerStream(controller);
      if (controller.signal.aborted) {
        unregister();
        if (request.cookies?.[SID_COOKIE] === session.sid) {
          reply.clearCookie(SID_COOKIE, { path: "/" });
        }
        return reply.code(401).send({
          ok: false,
          reason: "session_expired",
          message: "登录已过期，请重新登录",
        });
      }

      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        unregister();
      };
      // Client disconnect must abort the relay fetch even while it is still connecting.
      reply.raw.once("close", () => {
        controller.abort();
        cleanup();
      });

      try {
        const upstreamResponse = await fetchRelayLive(fetchFn, relayOrigin, grant, controller.signal);
        const stream = toNodeReadable(upstreamResponse);

        const contentType = upstreamResponse.headers.get("content-type") ?? "video/x-flv";
        reply.header("Content-Type", contentType);
        reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
        reply.header("Pragma", "no-cache");

        stream.once("close", cleanup);
        stream.once("error", cleanup);

        return reply.send(stream);
      } catch (error) {
        cleanup();
        if (controller.signal.aborted) {
          return reply.code(499).send({ ok: false, reason: "client_closed" });
        }
        const message = error instanceof RelayError ? error.message : "本地视频中继不可用";
        return reply.code(502).send({ ok: false, reason: "relay_unavailable", message });
      }
    },
  );

  /* -------------------------------------------------------------- playback */

  function parsePositiveInt(value: unknown): number | null {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      const parsed = Number(value.trim());
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
    return null;
  }

  function resolvePlaybackGrant(
    session: Session,
    deviceId: string,
    query: { grant?: unknown; startTime?: unknown } | undefined,
    reply: FastifyReply,
  ): (PlaybackGrant & { startTime: number }) | null {
    const rawGrantId = query?.grant;
    const grantId =
      typeof rawGrantId === "string" && rawGrantId.length > 0 ? rawGrantId : undefined;
    if (!grantId) {
      void reply.code(403).send({
        ok: false,
        reason: "grant_invalid",
        message: "缺少回放授权，请重新获取回放地址",
      });
      return null;
    }
    const grant = session.getGrantById(grantId, deviceId);
    if (!grant || grant.mode !== "playback" || typeof grant.startTime !== "number") {
      void reply.code(403).send({
        ok: false,
        reason: "grant_expired",
        message: "回放授权无效或已过期，请重新选择时间点",
      });
      return null;
    }
    if (query?.startTime !== undefined) {
      const requestedStart = parsePositiveInt(query.startTime);
      if (requestedStart === null || requestedStart !== grant.startTime) {
        void reply.code(403).send({
          ok: false,
          reason: "grant_invalid",
          message: "回放时间与授权不匹配",
        });
        return null;
      }
    }
    return grant as PlaybackGrant & { startTime: number };
  }

  app.get<{ Params: { id: string } }>(
    "/api/devices/:id/playback/records",
    async (request, reply) => {
      const session = requireSession(request, reply, sessions);
      if (!session) return reply;

      if (!(await ensureDevicesLoaded(session, upstream, request, reply, sessions))) return reply;

      const device = deviceOrForbidden(session, request.params.id, reply);
      if (!device) return reply;

      if (device.protocol === "tutk") {
        return reply.code(200).send({ ok: true, mode: "tutk", reason: "protocol_unsupported" });
      }
      if (!device.online) {
        return reply.code(409).send({ ok: false, reason: "offline", message: "设备当前离线" });
      }
      if (device.p2pDeviceName.length === 0 || device.productId.length === 0) {
        return reply.code(422).send({
          ok: false,
          reason: "missing_fields",
          message: "设备缺少 P2P 参数",
        });
      }
      if (device.protocol !== "tencent") {
        return reply.code(422).send({
          ok: false,
          reason: "protocol_unsupported",
          message: "暂不支持该设备的回放协议",
        });
      }

      let xp2pInfo = session.getValidGrant(device.deviceId)?.xp2pInfo;
      if (!xp2pInfo) {
        try {
          xp2pInfo = await upstream.getP2pInfo(session, device);
        } catch (error) {
          if (error instanceof SessionExpiredError) {
            return handleSessionExpired(error, session, request, reply, sessions);
          }
          const message = error instanceof Error ? error.message : "获取 XP2P 票据失败";
          return reply.code(502).send({ ok: false, reason: "upstream_error", message });
        }
      }
      if (session.isDestroyed) {
        if (request.cookies?.[SID_COOKIE] === session.sid) {
          reply.clearCookie(SID_COOKIE, { path: "/" });
        }
        return reply.code(401).send({
          ok: false,
          reason: "session_expired",
          message: "登录已过期，请重新登录",
        });
      }
      if (!xp2pInfo) {
        return reply.code(422).send({
          ok: false,
          reason: "missing_fields",
          message: "未获取到 XP2P 票据",
        });
      }

      try {
        const records = await fetchRelayRecords(
          fetchFn,
          relayOrigin,
          relayTargetFor(device, xp2pInfo),
        );
        return reply.code(200).send({ ok: true, mode: "tencent", ...records });
      } catch (error) {
        if (error instanceof RelayError) {
          const status = error.status === 504 ? 504 : 502;
          return reply.code(status).send({
            ok: false,
            reason: status === 504 ? "records_timeout" : "relay_unavailable",
            message: error.message,
          });
        }
        return reply.code(502).send({
          ok: false,
          reason: "relay_unavailable",
          message: "获取 SD 卡录像索引失败",
        });
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { startTime?: unknown } }>(
    "/api/devices/:id/playback/stream",
    async (request, reply) => {
      const session = requireSession(request, reply, sessions);
      if (!session) return reply;

      if (!(await ensureDevicesLoaded(session, upstream, request, reply, sessions))) return reply;

      const device = deviceOrForbidden(session, request.params.id, reply);
      if (!device) return reply;

      if (device.protocol === "tutk") {
        return reply.code(200).send({ ok: true, mode: "tutk", reason: "protocol_unsupported" });
      }
      if (!device.online) {
        return reply.code(409).send({ ok: false, reason: "offline", message: "设备当前离线" });
      }
      if (device.p2pDeviceName.length === 0 || device.productId.length === 0) {
        return reply.code(422).send({
          ok: false,
          reason: "missing_fields",
          message: "设备缺少 P2P 参数",
        });
      }
      if (device.protocol !== "tencent") {
        return reply.code(422).send({
          ok: false,
          reason: "protocol_unsupported",
          message: "暂不支持该设备的回放协议",
        });
      }

      const startTime = parsePositiveInt(request.query?.startTime);
      if (startTime === null) {
        return reply.code(400).send({
          ok: false,
          reason: "invalid_start_time",
          message: "无效的回放起始时间",
        });
      }

      let xp2pInfo: string | undefined;
      try {
        xp2pInfo = await upstream.getP2pInfo(session, device);
      } catch (error) {
        if (error instanceof SessionExpiredError) {
          return handleSessionExpired(error, session, request, reply, sessions);
        }
        const message = error instanceof Error ? error.message : "获取 XP2P 票据失败";
        return reply.code(502).send({ ok: false, reason: "upstream_error", message });
      }
      if (session.isDestroyed) {
        if (request.cookies?.[SID_COOKIE] === session.sid) {
          reply.clearCookie(SID_COOKIE, { path: "/" });
        }
        return reply.code(401).send({
          ok: false,
          reason: "session_expired",
          message: "登录已过期，请重新登录",
        });
      }
      if (!xp2pInfo) {
        return reply.code(422).send({
          ok: false,
          reason: "missing_fields",
          message: "未获取到 XP2P 票据",
        });
      }

      const grant: PlaybackGrant = {
        deviceId: device.deviceId,
        xp2pInfo,
        productId: device.productId,
        p2pDeviceName: device.p2pDeviceName,
        quality: DEFAULT_LIVE_QUALITY,
        mode: "playback",
        startTime,
        expiresAt: nowFn() + PLAYBACK_GRANT_TTL_MS,
      };
      const grantId = session.setGrant(grant);
      const encodedId = encodeURIComponent(device.deviceId);
      const encodedGrant = encodeURIComponent(grantId);
      return reply.code(200).send({
        ok: true,
        mode: "tencent",
        startTime,
        streamUrl: `/playback/${encodedId}.flv?grant=${encodedGrant}`,
        downloadUrl: `/playback/${encodedId}/download?grant=${encodedGrant}`,
        expiresIn: PLAYBACK_GRANT_TTL_MS / 1_000,
      });
    },
  );

  app.get<{
    Params: { deviceId: string };
    Querystring: { grant?: unknown; startTime?: unknown };
  }>("/playback/:deviceId.flv", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;

    const deviceId = request.params.deviceId;
    if (!deviceOrForbidden(session, deviceId, reply)) return reply;

    const grant = resolvePlaybackGrant(session, deviceId, request.query, reply);
    if (!grant) return reply;

    const controller = new AbortController();
    if (session.isDestroyed) {
      controller.abort();
      if (request.cookies?.[SID_COOKIE] === session.sid) {
        reply.clearCookie(SID_COOKIE, { path: "/" });
      }
      return reply.code(401).send({
        ok: false,
        reason: "session_expired",
        message: "登录已过期，请重新登录",
      });
    }

    const unregister = session.registerStream(controller);
    if (controller.signal.aborted) {
      unregister();
      return reply.code(401).send({
        ok: false,
        reason: "session_expired",
        message: "登录已过期，请重新登录",
      });
    }

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      unregister();
    };
    reply.raw.once("close", () => {
      controller.abort();
      cleanup();
    });

    try {
      const upstreamResponse = await fetchRelayPlayback(
        fetchFn,
        relayOrigin,
        grant,
        grant.startTime,
        controller.signal,
      );
      const stream = toNodeReadable(upstreamResponse);
      const contentType = upstreamResponse.headers.get("content-type") ?? "video/x-flv";
      reply.header("Content-Type", contentType);
      reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
      reply.header("Pragma", "no-cache");

      stream.once("close", cleanup);
      stream.once("error", cleanup);
      return reply.send(stream);
    } catch (error) {
      cleanup();
      if (controller.signal.aborted) {
        return reply.code(499).send({ ok: false, reason: "client_closed" });
      }
      const message = error instanceof RelayError ? error.message : "本地视频中继不可用";
      return reply.code(502).send({ ok: false, reason: "relay_unavailable", message });
    }
  });

  app.get<{
    Params: { deviceId: string };
    Querystring: { grant?: unknown; startTime?: unknown; duration?: unknown };
  }>("/playback/:deviceId/download", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;

    const deviceId = request.params.deviceId;
    if (!deviceOrForbidden(session, deviceId, reply)) return reply;

    const grant = resolvePlaybackGrant(session, deviceId, request.query, reply);
    if (!grant) return reply;

    const rawDuration = request.query?.duration;
    let durationSec = 60;
    if (rawDuration !== undefined) {
      const parsed = parsePositiveInt(rawDuration);
      if (parsed === null || parsed < 10 || parsed > 7200) {
        return reply.code(400).send({
          ok: false,
          reason: "invalid_duration",
          message: "保存时长须在 10 到 7200 秒（2 小时）之间",
        });
      }
      durationSec = parsed;
    }

    const controller = new AbortController();
    if (session.isDestroyed) {
      controller.abort();
      return reply.code(401).send({
        ok: false,
        reason: "session_expired",
        message: "登录已过期，请重新登录",
      });
    }

    const unregister = session.registerStream(controller);
    if (controller.signal.aborted) {
      unregister();
      return reply.code(401).send({
        ok: false,
        reason: "session_expired",
        message: "登录已过期，请重新登录",
      });
    }

    let cleaned = false;
    let intentionalStop = false;
    const wallClockTimer = setTimeout(
      () => {
        intentionalStop = true;
        controller.abort();
      },
      Math.max(120_000, durationSec * 2_000 + 60_000),
    );
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(wallClockTimer);
      unregister();
    };
    reply.raw.once("close", () => {
      controller.abort();
      cleanup();
    });

    try {
      const upstreamResponse = await fetchRelayPlayback(
        fetchFn,
        relayOrigin,
        grant,
        grant.startTime,
        controller.signal,
      );
      const source = toNodeReadable(upstreamResponse);
      const limiter = createFlvDurationLimiter({
        durationSec,
        onLimitReached: () => {
          intentionalStop = true;
          controller.abort();
          source.unpipe(limiter);
          source.destroy();
        },
      });
      // Swallow expected abort errors from upstream once the limiter intentionally finished.
      source.on("error", err => {
        if (intentionalStop) return;
        limiter.destroy(err);
      });
      source.pipe(limiter);

      const safeFilename = `hmbb-playback-${grant.startTime}-${durationSec}s.flv`;
      reply.header("Content-Type", "video/x-flv");
      reply.header("Content-Disposition", `attachment; filename="${safeFilename}"`);
      reply.header("Cache-Control", "no-store");

      limiter.once("close", cleanup);
      limiter.once("error", cleanup);
      return reply.send(limiter);
    } catch (error) {
      cleanup();
      if (controller.signal.aborted && !intentionalStop) {
        return reply.code(499).send({ ok: false, reason: "client_closed" });
      }
      const message = error instanceof RelayError ? error.message : "本地视频中继不可用";
      return reply.code(502).send({ ok: false, reason: "relay_unavailable", message });
    }
  });

  /* --------------------------------------------------------------- webdav */

  function parseWebdavInput(raw: unknown): WebdavConfigInput | undefined {
    if (!isRecord(raw)) return undefined;
    return {
      url: typeof raw.url === "string" ? raw.url : undefined,
      username: typeof raw.username === "string" ? raw.username : undefined,
      password: typeof raw.password === "string" ? raw.password : undefined,
      basePath: typeof raw.basePath === "string" ? raw.basePath : undefined,
      useServerConfig: typeof raw.useServerConfig === "boolean" ? raw.useServerConfig : undefined,
    };
  }

  function formatUtcOffsetParts(unixSec: number, offsetHours = 8): { dateStr: string; timeStr: string } {
    const d = new Date((unixSec + Math.round(offsetHours * 3600)) * 1000);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return {
      dateStr: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
      timeStr: `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`,
    };
  }

  app.get("/api/webdav/status", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;
    return reply.code(200).send({
      ok: true,
      serverConfigured: webdavEnv.url.length > 0,
      basePath: webdavEnv.basePath || "/hmbb-playback",
    });
  });

  app.post("/api/webdav/test", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;

    const body = isRecord(request.body) ? request.body : undefined;
    let config;
    try {
      config = resolveWebdavConfig(parseWebdavInput(body), webdavEnv);
    } catch (error) {
      if (error instanceof WebdavError) {
        return reply.code(error.status ?? 400).send({
          ok: false,
          reason: "webdav_invalid",
          message: error.message,
        });
      }
      throw error;
    }

    try {
      await testWebdavConnection(fetchFn, config);
      return reply.code(200).send({ ok: true, message: "WebDAV 连接成功" });
    } catch (error) {
      const status = error instanceof WebdavError ? (error.status ?? 502) : 502;
      const message = error instanceof Error ? error.message : "WebDAV 连接测试失败";
      return reply.code(status).send({ ok: false, reason: "webdav_error", message });
    }
  });

  app.post<{ Params: { id: string } }>(
    "/api/devices/:id/playback/save-webdav",
    async (request, reply) => {
      const session = requireSession(request, reply, sessions);
      if (!session) return reply;

      if (!(await ensureDevicesLoaded(session, upstream, request, reply, sessions))) return reply;

      const device = deviceOrForbidden(session, request.params.id, reply);
      if (!device) return reply;

      if (device.protocol === "tutk") {
        return reply.code(422).send({
          ok: false,
          reason: "protocol_unsupported",
          message: "旧版 TUTK 设备暂不支持网页回放保存",
        });
      }
      if (!device.online) {
        return reply.code(409).send({ ok: false, reason: "offline", message: "设备当前离线" });
      }
      if (device.p2pDeviceName.length === 0 || device.productId.length === 0) {
        return reply.code(422).send({ ok: false, reason: "missing_fields", message: "设备缺少 P2P 参数" });
      }
      if (device.protocol !== "tencent") {
        return reply.code(422).send({
          ok: false,
          reason: "protocol_unsupported",
          message: "暂不支持该设备的回放协议",
        });
      }

      const body = isRecord(request.body) ? request.body : undefined;
      const startTime = parsePositiveInt(body?.startTime);
      if (startTime === null) {
        return reply.code(400).send({
          ok: false,
          reason: "invalid_start_time",
          message: "无效的回放起始时间",
        });
      }

      let durationSec = 60;
      if (body?.duration !== undefined) {
        const parsedDuration = parsePositiveInt(body.duration);
        if (parsedDuration === null || parsedDuration < 10 || parsedDuration > 7200) {
          return reply.code(400).send({
            ok: false,
            reason: "invalid_duration",
            message: "保存时长须在 10 到 7200 秒（2 小时）之间",
          });
        }
        durationSec = parsedDuration;
      }

      let webdavConfig;
      try {
        webdavConfig = resolveWebdavConfig(parseWebdavInput(body?.webdav), webdavEnv);
      } catch (error) {
        if (error instanceof WebdavError) {
          return reply.code(error.status ?? 400).send({
            ok: false,
            reason: "webdav_invalid",
            message: error.message,
          });
        }
        throw error;
      }

      let xp2pInfo: string | undefined;
      try {
        xp2pInfo = await upstream.getP2pInfo(session, device);
      } catch (error) {
        if (error instanceof SessionExpiredError) {
          return handleSessionExpired(error, session, request, reply, sessions);
        }
        const message = error instanceof Error ? error.message : "获取 XP2P 票据失败";
        return reply.code(502).send({ ok: false, reason: "upstream_error", message });
      }
      if (session.isDestroyed) {
        if (request.cookies?.[SID_COOKIE] === session.sid) {
          reply.clearCookie(SID_COOKIE, { path: "/" });
        }
        return reply.code(401).send({
          ok: false,
          reason: "session_expired",
          message: "登录已过期，请重新登录",
        });
      }
      if (!xp2pInfo) {
        return reply.code(422).send({
          ok: false,
          reason: "missing_fields",
          message: "未获取到 XP2P 票据",
        });
      }

      const grant: PlaybackGrant = {
        deviceId: device.deviceId,
        xp2pInfo,
        productId: device.productId,
        p2pDeviceName: device.p2pDeviceName,
        quality: DEFAULT_LIVE_QUALITY,
        mode: "playback",
        startTime,
        expiresAt: nowFn() + PLAYBACK_GRANT_TTL_MS,
      };

      const relayController = new AbortController();
      const uploadController = new AbortController();
      const unregisterRelay = session.registerStream(relayController);
      const unregisterUpload = session.registerStream(uploadController);
      if (relayController.signal.aborted || uploadController.signal.aborted) {
        unregisterRelay();
        unregisterUpload();
        return reply.code(401).send({
          ok: false,
          reason: "session_expired",
          message: "登录已过期，请重新登录",
        });
      }

      let cleaned = false;
      let intentionalStop = false;
      let truncatedReason: "max_bytes" | "timeout" | null = null;
      const wallClockTimer = setTimeout(
        () => {
          truncatedReason = "timeout";
          relayController.abort();
          uploadController.abort();
        },
        Math.max(120_000, durationSec * 2_000 + 60_000),
      );
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(wallClockTimer);
        unregisterRelay();
        unregisterUpload();
      };
      reply.raw.once("close", () => {
        if (!reply.raw.writableEnded) {
          relayController.abort();
          uploadController.abort();
        }
        cleanup();
      });

      try {
        const upstreamResponse = await fetchRelayPlayback(
          fetchFn,
          relayOrigin,
          grant,
          startTime,
          relayController.signal,
        );
        const source = toNodeReadable(upstreamResponse);
        const limiter = createFlvDurationLimiter({
          durationSec,
          onLimitReached: reason => {
            if (reason === "max_bytes") truncatedReason = "max_bytes";
            intentionalStop = true;
            relayController.abort();
            source.unpipe(limiter);
            source.destroy();
          },
        });
        source.on("error", err => {
          if (intentionalStop) return;
          limiter.destroy(err);
        });
        source.pipe(limiter);

        const { dateStr, timeStr } = formatUtcOffsetParts(startTime, 8);
        const baseSegments = webdavConfig.basePath
          .split("/")
          .filter(Boolean)
          .map(s => sanitizePathSegment(s, "hmbb-playback"));
        const deviceSegment = sanitizePathSegment(
          device.deviceName || device.deviceId,
          device.deviceId,
        );
        const dirSegments = [...baseSegments, deviceSegment, dateStr];
        const filename = `hmbb-${dateStr.replaceAll("-", "")}-${timeStr}-${durationSec}s.flv`;

        const result = await uploadFlvStreamToWebdav(
          fetchFn,
          webdavConfig,
          dirSegments,
          filename,
          limiter,
          uploadController.signal,
        );
        cleanup();

        if (truncatedReason === "max_bytes") {
          return reply.code(502).send({
            ok: false,
            reason: "stream_truncated",
            message: "视频体积超出单文件上限，建议缩短分片时长后重试",
          });
        }
        if (result.bytes === 0) {
          return reply.code(502).send({
            ok: false,
            reason: "empty_stream",
            message: "未获取到有效回放视频数据，请确认该时间段存在录像",
          });
        }

        return reply.code(200).send({
          ok: true,
          remotePath: result.remotePath,
          bytes: result.bytes,
          duration: durationSec,
        });
      } catch (error) {
        cleanup();
        if (uploadController.signal.aborted && !intentionalStop) {
          return reply.code(499).send({ ok: false, reason: "client_closed" });
        }
        if (error instanceof WebdavError) {
          return reply.code(error.status ?? 502).send({
            ok: false,
            reason: "webdav_error",
            message: error.message,
          });
        }
        if (error instanceof RelayError) {
          return reply.code(502).send({
            ok: false,
            reason: "relay_unavailable",
            message: error.message,
          });
        }
        const message = error instanceof Error ? error.message : "保存到 WebDAV 失败";
        return reply.code(502).send({ ok: false, reason: "webdav_error", message });
      }
    },
  );

  /* ---------------------------------------------------------------- samba */

  function parseSambaInput(raw: unknown): SambaConfigInput | undefined {
    if (!isRecord(raw)) return undefined;
    return {
      share: typeof raw.share === "string" ? raw.share : undefined,
      username: typeof raw.username === "string" ? raw.username : undefined,
      password: typeof raw.password === "string" ? raw.password : undefined,
      domain: typeof raw.domain === "string" ? raw.domain : undefined,
      basePath: typeof raw.basePath === "string" ? raw.basePath : undefined,
      useServerConfig: typeof raw.useServerConfig === "boolean" ? raw.useServerConfig : undefined,
    };
  }

  app.get("/api/samba/status", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;
    return reply.code(200).send({
      ok: true,
      serverConfigured: sambaEnv.share.length > 0,
      basePath: sambaEnv.basePath || "/hmbb-playback",
    });
  });

  app.post("/api/samba/test", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;

    const body = isRecord(request.body) ? request.body : undefined;
    let config;
    try {
      config = resolveSambaConfig(parseSambaInput(body), sambaEnv);
    } catch (error) {
      if (error instanceof SambaError) {
        return reply.code(error.status ?? 400).send({
          ok: false,
          reason: "samba_invalid",
          message: error.message,
        });
      }
      throw error;
    }

    try {
      await testSambaConnection(config, sambaRunner);
      return reply.code(200).send({ ok: true, message: "Samba 连接成功" });
    } catch (error) {
      const status = error instanceof SambaError ? (error.status ?? 502) : 502;
      const message = error instanceof Error ? error.message : "Samba 连接测试失败";
      return reply.code(status).send({ ok: false, reason: "samba_error", message });
    }
  });

  app.post<{ Params: { id: string } }>(
    "/api/devices/:id/playback/save-samba",
    async (request, reply) => {
      const session = requireSession(request, reply, sessions);
      if (!session) return reply;

      if (!(await ensureDevicesLoaded(session, upstream, request, reply, sessions))) return reply;

      const device = deviceOrForbidden(session, request.params.id, reply);
      if (!device) return reply;

      if (device.protocol === "tutk") {
        return reply.code(422).send({
          ok: false,
          reason: "protocol_unsupported",
          message: "旧版 TUTK 设备暂不支持网页回放保存",
        });
      }
      if (!device.online) {
        return reply.code(409).send({ ok: false, reason: "offline", message: "设备当前离线" });
      }
      if (device.p2pDeviceName.length === 0 || device.productId.length === 0) {
        return reply.code(422).send({ ok: false, reason: "missing_fields", message: "设备缺少 P2P 参数" });
      }
      if (device.protocol !== "tencent") {
        return reply.code(422).send({
          ok: false,
          reason: "protocol_unsupported",
          message: "暂不支持该设备的回放协议",
        });
      }

      const body = isRecord(request.body) ? request.body : undefined;
      const startTime = parsePositiveInt(body?.startTime);
      if (startTime === null) {
        return reply.code(400).send({
          ok: false,
          reason: "invalid_start_time",
          message: "无效的回放起始时间",
        });
      }

      let durationSec = 60;
      if (body?.duration !== undefined) {
        const parsedDuration = parsePositiveInt(body.duration);
        if (parsedDuration === null || parsedDuration < 10 || parsedDuration > 7200) {
          return reply.code(400).send({
            ok: false,
            reason: "invalid_duration",
            message: "保存时长须在 10 到 7200 秒（2 小时）之间",
          });
        }
        durationSec = parsedDuration;
      }

      let sambaConfig;
      try {
        sambaConfig = resolveSambaConfig(parseSambaInput(body?.samba), sambaEnv);
      } catch (error) {
        if (error instanceof SambaError) {
          return reply.code(error.status ?? 400).send({
            ok: false,
            reason: "samba_invalid",
            message: error.message,
          });
        }
        throw error;
      }

      let xp2pInfo: string | undefined;
      try {
        xp2pInfo = await upstream.getP2pInfo(session, device);
      } catch (error) {
        if (error instanceof SessionExpiredError) {
          return handleSessionExpired(error, session, request, reply, sessions);
        }
        const message = error instanceof Error ? error.message : "获取 XP2P 票据失败";
        return reply.code(502).send({ ok: false, reason: "upstream_error", message });
      }
      if (session.isDestroyed) {
        if (request.cookies?.[SID_COOKIE] === session.sid) {
          reply.clearCookie(SID_COOKIE, { path: "/" });
        }
        return reply.code(401).send({
          ok: false,
          reason: "session_expired",
          message: "登录已过期，请重新登录",
        });
      }
      if (!xp2pInfo) {
        return reply.code(422).send({
          ok: false,
          reason: "missing_fields",
          message: "未获取到 XP2P 票据",
        });
      }

      const grant: PlaybackGrant = {
        deviceId: device.deviceId,
        xp2pInfo,
        productId: device.productId,
        p2pDeviceName: device.p2pDeviceName,
        quality: DEFAULT_LIVE_QUALITY,
        mode: "playback",
        startTime,
        expiresAt: nowFn() + PLAYBACK_GRANT_TTL_MS,
      };

      const relayController = new AbortController();
      const uploadController = new AbortController();
      const unregisterRelay = session.registerStream(relayController);
      const unregisterUpload = session.registerStream(uploadController);
      if (relayController.signal.aborted || uploadController.signal.aborted) {
        unregisterRelay();
        unregisterUpload();
        return reply.code(401).send({
          ok: false,
          reason: "session_expired",
          message: "登录已过期，请重新登录",
        });
      }

      const timeoutMs = Math.max(120_000, durationSec * 2_000 + 60_000);
      let cleaned = false;
      let intentionalStop = false;
      let truncatedReason: "max_bytes" | "timeout" | null = null;
      const wallClockTimer = setTimeout(() => {
        truncatedReason = "timeout";
        relayController.abort();
        uploadController.abort();
      }, timeoutMs);
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(wallClockTimer);
        unregisterRelay();
        unregisterUpload();
      };
      reply.raw.once("close", () => {
        if (!reply.raw.writableEnded) {
          relayController.abort();
          uploadController.abort();
        }
        cleanup();
      });

      try {
        const upstreamResponse = await fetchRelayPlayback(
          fetchFn,
          relayOrigin,
          grant,
          startTime,
          relayController.signal,
        );
        const source = toNodeReadable(upstreamResponse);
        const limiter = createFlvDurationLimiter({
          durationSec,
          onLimitReached: reason => {
            if (reason === "max_bytes") truncatedReason = "max_bytes";
            intentionalStop = true;
            relayController.abort();
            source.unpipe(limiter);
            source.destroy();
          },
        });
        source.on("error", err => {
          if (intentionalStop) return;
          limiter.destroy(err);
        });
        source.pipe(limiter);

        const { dateStr, timeStr } = formatUtcOffsetParts(startTime, 8);
        const baseSegments = sambaConfig.basePath
          .split("/")
          .filter(Boolean)
          .map(s => sanitizeSambaSegment(s, "hmbb-playback"));
        const deviceSegment = sanitizeSambaSegment(
          device.deviceName || device.deviceId,
          device.deviceId,
        );
        const dirSegments = [...baseSegments, deviceSegment, dateStr];
        const filename = `hmbb-${dateStr.replaceAll("-", "")}-${timeStr}-${durationSec}s.flv`;

        const result = await uploadFlvStreamToSamba(
          sambaConfig,
          dirSegments,
          filename,
          limiter,
          sambaRunner,
          uploadController.signal,
          timeoutMs,
        );
        cleanup();

        if (truncatedReason === "max_bytes") {
          return reply.code(502).send({
            ok: false,
            reason: "stream_truncated",
            message: "视频体积超出单文件上限，建议缩短分片时长后重试",
          });
        }
        if (result.bytes === 0) {
          return reply.code(502).send({
            ok: false,
            reason: "empty_stream",
            message: "未获取到有效回放视频数据，请确认该时间段存在录像",
          });
        }

        return reply.code(200).send({
          ok: true,
          remotePath: result.remotePath,
          bytes: result.bytes,
          duration: durationSec,
        });
      } catch (error) {
        cleanup();
        if (uploadController.signal.aborted && !intentionalStop) {
          return reply.code(499).send({ ok: false, reason: "client_closed" });
        }
        if (error instanceof SambaError) {
          return reply.code(error.status ?? 502).send({
            ok: false,
            reason: "samba_error",
            message: error.message,
          });
        }
        if (error instanceof RelayError) {
          return reply.code(502).send({
            ok: false,
            reason: "relay_unavailable",
            message: error.message,
          });
        }
        const message = error instanceof Error ? error.message : "保存到 Samba 失败";
        return reply.code(502).send({ ok: false, reason: "samba_error", message });
      }
    },
  );

  /* ----------------------------------------------------------------- cloud */

  /** Positive safe integer from a query value, or `null` (cap applies when given). */
  function parseCloudInt(value: unknown, cap = Number.MAX_SAFE_INTEGER): number | null {
    const parsed = parsePositiveInt(value);
    return parsed !== null && parsed <= cap ? parsed : null;
  }

  /** Common prefix of every cloud route: session, device whitelist, device ownership. */
  async function beginCloudRequest(
    request: FastifyRequest & { params: { id: string } },
    reply: FastifyReply,
  ): Promise<{ session: Session; device: DeviceItem } | null> {
    const session = requireSession(request, reply, sessions);
    if (!session) return null;
    if (!(await ensureDevicesLoaded(session, upstream, request, reply, sessions))) return null;
    const device = deviceOrForbidden(session, request.params.id, reply);
    if (!device) return null;
    return { session, device };
  }

  /** Maps upstream failures of the two list endpoints onto the browser contract. */
  function handleCloudListError(
    error: unknown,
    session: Session,
    request: FastifyRequest,
    reply: FastifyReply,
  ): FastifyReply {
    if (error instanceof SessionExpiredError) {
      return handleSessionExpired(error, session, request, reply, sessions);
    }
    const message = error instanceof UpstreamError || error instanceof Error ? error.message : "获取云端记录失败";
    return reply.code(502).send({ ok: false, reason: "upstream_error", message });
  }

  /** Binds one raw upstream entry to an opaque `mediaId` of this session. */
  function registerCloudRef(
    session: Session,
    device: DeviceItem,
    raw: { id: string; eventTime: string; mediaUrl: string; secretName: string; kind: CloudMediaKind },
    filename: string,
  ): string {
    return session.registerCloudMedia({
      deviceId: device.deviceId,
      url: raw.mediaUrl,
      secretName: raw.secretName,
      kind: raw.kind,
      filename,
      eventTime: raw.eventTime,
    });
  }

  /** Resolves `mediaId` for `device` and returns the session's store; `null` after replying. */
  function resolveCloudRef(
    session: Session,
    device: DeviceItem,
    mediaId: string,
    reply: FastifyReply,
  ): { ref: CloudMediaRef; store: NonNullable<ReturnType<Session["getCloudMediaStore"]>> } | null {
    // The id is only meaningful inside this session and only for the device it was listed for.
    const ref = session.getCloudMedia(mediaId);
    const store = session.getCloudMediaStore();
    if (!ref || !store || ref.deviceId !== device.deviceId) {
      void reply.code(404).send(MEDIA_EXPIRED);
      return null;
    }
    return { ref, store };
  }

  /** Replies a {@link CloudMediaError} and returns `true`; `false` for any other error. */
  function replyCloudMediaError(error: unknown, reply: FastifyReply, fallback: string): FastifyReply {
    if (error instanceof CloudMediaError) {
      return reply.code(error.status).send({ ok: false, reason: error.reason, message: error.message });
    }
    const message = error instanceof Error ? error.message : fallback;
    return reply.code(502).send({ ok: false, reason: "media_fetch_failed", message });
  }

  app.get<{ Params: { id: string }; Querystring: { findDate?: unknown; pageNum?: unknown; pageSize?: unknown } }>(
    "/api/devices/:id/cloud/events",
    async (request, reply) => {
      const ctx = await beginCloudRequest(request, reply);
      if (!ctx) return reply;
      const { session, device } = ctx;

      const pageNum = parseCloudInt(request.query?.pageNum ?? 1);
      const pageSize = parseCloudInt(request.query?.pageSize ?? 20, MAX_CLOUD_PAGE_SIZE);
      const findDate = request.query?.findDate;
      if (pageNum === null || pageSize === null) {
        return reply.code(400).send({ ok: false, reason: "invalid_request", message: "分页参数无效" });
      }
      if (findDate !== undefined && (typeof findDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(findDate))) {
        return reply.code(400).send({ ok: false, reason: "invalid_request", message: "日期格式应为 YYYY-MM-DD" });
      }

      let page;
      try {
        page = await upstream.getBabyEventsByDeviceId(session, device, {
          findDate: typeof findDate === "string" ? findDate : undefined,
          pageNum,
          pageSize,
        });
      } catch (error) {
        return handleCloudListError(error, session, request, reply);
      }
      if (session.isDestroyed) return replySessionDestroyed(request, reply, session);

      const items: CloudEventItem[] = page.items.map(raw => {
        const filename = buildCloudMediaFilename(raw.id, raw.eventTime, raw.kind);
        return {
          id: raw.id,
          mediaId: registerCloudRef(session, device, raw, filename),
          deviceId: device.deviceId,
          eventTime: raw.eventTime,
          eventType: raw.eventType,
          kind: raw.kind,
          filename,
        };
      });
      const result: CloudListResult<CloudEventItem> = {
        items,
        total: page.total,
        pageNum: page.pageNum,
        pageSize: page.pageSize,
        hasMore: page.hasMore,
      };
      return reply.code(200).send({ ok: true, ...result });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { pageNum?: unknown; pageSize?: unknown; dataType?: unknown } }>(
    "/api/devices/:id/cloud/moments",
    async (request, reply) => {
      const ctx = await beginCloudRequest(request, reply);
      if (!ctx) return reply;
      const { session, device } = ctx;

      const pageNum = parseCloudInt(request.query?.pageNum ?? 1);
      const pageSize = parseCloudInt(request.query?.pageSize ?? 20, MAX_CLOUD_PAGE_SIZE);
      const dataType = parseCloudInt(request.query?.dataType ?? 0);
      if (pageNum === null || pageSize === null || dataType === null) {
        return reply.code(400).send({ ok: false, reason: "invalid_request", message: "分页参数无效" });
      }

      let page;
      try {
        page = await upstream.getMarvellousInfo(session, device, { pageNum, pageSize, dataType });
      } catch (error) {
        return handleCloudListError(error, session, request, reply);
      }
      if (session.isDestroyed) return replySessionDestroyed(request, reply, session);

      const items: CloudMomentItem[] = page.items.map(raw => {
        const filename = buildCloudMediaFilename(raw.id, raw.eventTime, raw.kind);
        const item: CloudMomentItem = {
          id: raw.id,
          mediaId: registerCloudRef(session, device, raw, filename),
          deviceId: device.deviceId,
          eventTime: raw.eventTime,
          createTime: raw.createTime,
          kind: raw.kind,
          filename,
        };
        // The cover image is addressed through its own opaque id so its OSS URL stays hidden too.
        if (raw.thumbUrl.length > 0 && raw.thumbUrl !== raw.mediaUrl) {
          item.thumbMediaId = registerCloudRef(
            session,
            device,
            { ...raw, mediaUrl: raw.thumbUrl, kind: "image" },
            buildCloudMediaFilename(`${raw.id}-thumb`, raw.eventTime, "image"),
          );
        }
        return item;
      });
      const result: CloudListResult<CloudMomentItem> = {
        items,
        total: page.total,
        pageNum: page.pageNum,
        pageSize: page.pageSize,
        hasMore: page.hasMore,
      };
      return reply.code(200).send({ ok: true, ...result });
    },
  );

  app.get<{ Params: { id: string; mediaId: string }; Querystring: { download?: unknown } }>(
    "/api/devices/:id/cloud/media/:mediaId",
    async (request, reply) => {
      const ctx = await beginCloudRequest(request, reply);
      if (!ctx) return reply;
      const { session, device } = ctx;

      const resolved = resolveCloudRef(session, device, request.params.mediaId, reply);
      if (!resolved) return reply;
      const { ref, store } = resolved;

      let cached: CachedCloudMedia;
      try {
        cached = await store.fetch(ref, mediaFetchFn);
      } catch (error) {
        return replyCloudMediaError(error, reply, "云端媒体下载失败");
      }
      // Resumed after an await: logout / `500713` handled elsewhere may have destroyed the session
      // (and unlinked its temp files) while the download was running.
      if (session.isDestroyed) return replySessionDestroyed(request, reply, session);

      const isDownload = request.query?.download === "1" || request.query?.download === "true";
      reply.header("Cache-Control", "private, max-age=300");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Accept-Ranges", "bytes");
      reply.header("Content-Type", cached.mime);
      reply.header(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${cached.filename}"`,
      );

      const range = parseRangeHeader(request.headers.range, cached.size);
      if (range.kind === "unsatisfiable") {
        reply.header("Content-Range", `bytes */${cached.size}`);
        return reply.code(416).send({ ok: false, reason: "range_not_satisfiable", message: "请求的字节范围无效" });
      }
      if (range.kind === "range") {
        const { start, end } = range.range;
        reply.code(206);
        reply.header("Content-Range", `bytes ${start}-${end}/${cached.size}`);
        reply.header("Content-Length", String(end - start + 1));
        return reply.send(createReadStream(cached.path, { start, end }));
      }
      reply.header("Content-Length", String(cached.size));
      return reply.send(createReadStream(cached.path));
    },
  );

  /** Downloads `mediaId` and uploads the decrypted file; shared by the WebDAV and Samba routes. */
  async function saveCloudMedia(
    ctx: { session: Session; device: DeviceItem },
    request: FastifyRequest,
    reply: FastifyReply,
    upload: (cached: CachedCloudMedia, signal: AbortSignal) => Promise<{ remotePath: string; bytes: number }>,
    failure: { reason: string; fallback: string },
  ): Promise<FastifyReply> {
    const { session, device } = ctx;
    const body = isRecord(request.body) ? request.body : undefined;
    const mediaId = typeof body?.mediaId === "string" ? body.mediaId.trim() : "";
    if (mediaId.length === 0) {
      return reply.code(400).send({ ok: false, reason: "invalid_request", message: "缺少 mediaId" });
    }
    const resolved = resolveCloudRef(session, device, mediaId, reply);
    if (!resolved) return reply;
    const { ref, store } = resolved;

    // The download and the upload are both cancelled when the browser goes away or the
    // session dies (logout / upstream `500713`).
    const controller = new AbortController();
    const unregister = session.registerStream(controller);
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      unregister();
    };
    reply.raw.once("close", () => {
      if (!reply.raw.writableEnded) controller.abort();
      cleanup();
    });

    try {
      const cached = await store.fetch(ref, mediaFetchFn, controller.signal);
      if (session.isDestroyed) {
        cleanup();
        return replySessionDestroyed(request, reply, session);
      }
      const result = await upload(cached, controller.signal);
      cleanup();
      return reply.code(200).send({ ok: true, remotePath: result.remotePath, bytes: result.bytes });
    } catch (error) {
      cleanup();
      if (controller.signal.aborted) {
        return reply.code(499).send({ ok: false, reason: "client_closed" });
      }
      if (error instanceof CloudMediaError) {
        return replyCloudMediaError(error, reply, failure.fallback);
      }
      if (error instanceof WebdavError) {
        return reply.code(error.status ?? 502).send({ ok: false, reason: "webdav_error", message: error.message });
      }
      if (error instanceof SambaError) {
        return reply.code(error.status ?? 502).send({ ok: false, reason: "samba_error", message: error.message });
      }
      const message = error instanceof Error ? error.message : failure.fallback;
      return reply.code(502).send({ ok: false, reason: failure.reason, message });
    }
  }

  /** `<basePath>/<device>/cloud` segments shared by both save destinations. */
  function cloudDirSegments(device: DeviceItem, basePath: string, sanitize: (raw: string, fallback: string) => string): string[] {
    const baseSegments = basePath
      .split("/")
      .filter(Boolean)
      .map(segment => sanitize(segment, "hmbb-playback"));
    const deviceSegment = sanitize(device.deviceName || device.deviceId, device.deviceId);
    return [...baseSegments, deviceSegment, "cloud"];
  }

  app.post<{ Params: { id: string } }>("/api/devices/:id/cloud/save-webdav", async (request, reply) => {
    const ctx = await beginCloudRequest(request, reply);
    if (!ctx) return reply;

    const body = isRecord(request.body) ? request.body : undefined;
    let webdavConfig;
    try {
      webdavConfig = resolveWebdavConfig(parseWebdavInput(body?.webdav), webdavEnv);
    } catch (error) {
      if (error instanceof WebdavError) {
        return reply.code(error.status ?? 400).send({ ok: false, reason: "webdav_invalid", message: error.message });
      }
      throw error;
    }

    return saveCloudMedia(
      ctx,
      request,
      reply,
      async (cached, signal) =>
        uploadStreamToWebdav(
          fetchFn,
          webdavConfig,
          cloudDirSegments(ctx.device, webdavConfig.basePath, sanitizePathSegment),
          cached.filename,
          createReadStream(cached.path),
          cached.mime,
          signal,
        ),
      { reason: "webdav_error", fallback: "保存到 WebDAV 失败" },
    );
  });

  app.post<{ Params: { id: string } }>("/api/devices/:id/cloud/save-samba", async (request, reply) => {
    const ctx = await beginCloudRequest(request, reply);
    if (!ctx) return reply;

    const body = isRecord(request.body) ? request.body : undefined;
    let sambaConfig;
    try {
      sambaConfig = resolveSambaConfig(parseSambaInput(body?.samba), sambaEnv);
    } catch (error) {
      if (error instanceof SambaError) {
        return reply.code(error.status ?? 400).send({ ok: false, reason: "samba_invalid", message: error.message });
      }
      throw error;
    }

    return saveCloudMedia(
      ctx,
      request,
      reply,
      async (cached, signal) =>
        uploadFlvStreamToSamba(
          sambaConfig,
          cloudDirSegments(ctx.device, sambaConfig.basePath, sanitizeSambaSegment),
          cached.filename,
          createReadStream(cached.path),
          sambaRunner,
          signal,
        ),
      { reason: "samba_error", fallback: "保存到 Samba 失败" },
    );
  });

  /* --------------------------------------------------------------- command */

  app.post<{ Params: { id: string } }>("/api/devices/:id/command", async (request, reply) => {
    const session = requireSession(request, reply, sessions);
    if (!session) return reply;

    if (!(await ensureDevicesLoaded(session, upstream, request, reply, sessions))) return reply;

    // Device and control key come from the same device snapshot. The key stays in this process:
    // it is only ever used to encrypt the payload below and never appears in a response.
    const owned = session.getDeviceWithSecret(request.params.id);
    if (!owned) {
      return reply.code(403).send({ ok: false, reason: "forbidden", message: "无权访问该设备" });
    }
    const { device, secret } = owned;

    if (!device.canControl) {
      return reply.code(403).send({
        ok: false,
        reason: "control_forbidden",
        message: "当前共享权限不支持控制该设备",
      });
    }
    if (device.protocol !== "tencent") {
      return reply.code(422).send({
        ok: false,
        reason: "protocol_unsupported",
        message: "该设备不支持网页控制指令",
      });
    }
    if (!isCameraCommand(request.body)) {
      return reply.code(400).send({
        ok: false,
        reason: "invalid_command",
        message: "无效的控制指令",
      });
    }
    // Without the camera's own key the payload could not be encrypted for this device; never
    // fall back to another value (e.g. the deviceId) and never send it to the relay.
    if (!secret || secret.length === 0) {
      return reply.code(422).send({
        ok: false,
        reason: "missing_fields",
        message: "缺少设备控制密钥，请刷新设备列表后重试",
      });
    }

    // Reuse the ticket from a live grant when one is still valid; otherwise fetch a fresh one.
    let xp2pInfo = session.getValidGrant(device.deviceId)?.xp2pInfo;
    if (!xp2pInfo) {
      try {
        xp2pInfo = await upstream.getP2pInfo(session, device);
      } catch (error) {
        if (error instanceof SessionExpiredError) {
          return handleSessionExpired(error, session, request, reply, sessions);
        }
        const message = error instanceof Error ? error.message : "获取 XP2P 票据失败";
        return reply.code(502).send({ ok: false, reason: "upstream_error", message });
      }
      // Resumed after an await: logout or an upstream `500713` handled by another request may
      // have destroyed this session in the meantime. Never dispatch to the relay for it.
      if (session.isDestroyed) return replySessionDestroyed(request, reply, session);
    }
    if (!xp2pInfo) {
      return reply.code(422).send({
        ok: false,
        reason: "missing_fields",
        message: "未获取到 XP2P 票据",
      });
    }

    // The APK encrypts `sendMsg` with the camera's own key (`EncryptUtils.encrypt(sendMsg,
    // deviceSecrect)`), so the `cmd=` value is keyed by the device secret, not the deviceId.
    const rawCommand = buildCommandMessage(request.body, session.phone);
    const cmdPayload = buildXp2pCmdPayload(request.body, session.phone, secret);
    const outcome = await sendRelayCommand(fetchFn, relayOrigin, {
      productId: device.productId,
      p2pDeviceName: device.p2pDeviceName,
      xp2pInfo,
      cmdPayload,
      rawCommand,
    });

    switch (outcome.status) {
      case "timeout":
        return reply.code(504).send({
          ok: false,
          reason: "command_timeout",
          message: "设备响应超时，指令可能仍在执行，请勿重复操作",
        });
      case "unavailable":
        return reply.code(503).send({
          ok: false,
          reason: "relay_unavailable",
          message: "本地中继未就绪，指令未送达",
        });
      case "rejected":
        return reply.code(502).send({
          ok: false,
          reason: "device_rejected",
          message: "设备拒绝了该控制指令",
        });
      case "confirmed":
        return reply.code(200).send({ ok: true, relayed: true, confirmed: true, message: "设备已确认执行" });
      case "pending":
        return reply.code(200).send({
          ok: true,
          relayed: true,
          confirmed: false,
          message: "指令已转发至本地中继（待设备确认）",
        });
      default: {
        // Exhaustiveness guard: `outcome` is `never` here, so a new outcome variant fails to
        // compile until it is mapped above.
        const exhaustive: never = outcome;
        throw new Error(`unmapped relay command outcome ${String((exhaustive as RelayCommandOutcome).status)}`);
      }
    }
  });
}
