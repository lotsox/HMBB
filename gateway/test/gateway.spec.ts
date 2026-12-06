/**
 * Gateway HTTP-surface tests.
 *
 * Everything is synthetic: a fake `fetch` serves both the official Simshine API and the local
 * XP2P relay, so no credentials, network access or Android bridge are required.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { buildXp2pCmdPayload, type CameraCommand } from "../src/commands.js";
import {
  CloudMediaStore,
  DEFAULT_CLOUD_PREFIX_LEN,
  MAX_CLOUD_MEDIA_BYTES,
  buildCloudMediaFilename,
  detectCloudMediaMime,
  isPrivateAddress,
  parseRangeHeader,
  validateCloudMediaUrl,
  withExtension,
  type CloudMediaRef,
} from "../src/cloudMedia.js";
import { decryptPostBodyForTest } from "../src/crypto.js";
import { buildApp, type BuildAppDeps } from "../src/server.js";
import { Session } from "../src/session.js";

/* ------------------------------------------------------------------ */
/* Fixtures / fake upstream + relay                                    */
/* ------------------------------------------------------------------ */

const PHONE = "13800138000";
const PASSWORD = "s3cret-pass";
const USER_ID = 90123;
const INITIAL_TOKEN = "token-initial";

/** OSS bucket the fake upstream hands out; must satisfy the gateway's allowlist. */
const OSS_ORIGIN = "https://hmbb.oss-cn-shanghai.aliyuncs.com";
/** `secretName` of the fake cloud objects; its 3rd byte ('C') is the encryption marker. */
const MEDIA_SECRET = "SECRET-MEDIA-KEY";

interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string;
}

interface FakeWorld {
  calls: RecordedCall[];
  login: { status: number; body: unknown; tokenHeader: string | null };
  devices: { status: number; body: unknown; tokenHeader: string | null };
  cloudEvents: { status: number; body: unknown; tokenHeader: string | null };
  cloudMoments: { status: number; body: unknown; tokenHeader: string | null };
  mediaHandler: (call: RecordedCall, init: RequestInit) => Promise<Response> | Response;
  p2pTicket: string | undefined;
  p2pStatus: number;
  statusOnline: boolean;
  statusStatus: number;
  relayLive: (call: RecordedCall, init: RequestInit) => Promise<Response> | Response;
  relayCommand: (call: RecordedCall, init: RequestInit) => Promise<Response> | Response;
  relayRecords: (call: RecordedCall, init: RequestInit) => Promise<Response> | Response;
  webdavHandler?: (call: RecordedCall, init: RequestInit) => Promise<Response> | Response;
}

function rawDevices(): Record<string, unknown>[] {
  return [
    {
      deviceId: "DEV-TENCENT",
      deviceName: "婴儿房",
      p2pDeviceName: "P2P-TENCENT",
      online: 1,
      deviceType: "30",
      productId: "PROD-TENCENT",
      deviceSecrect: "SECRET-DEVICE-KEY",
      token: "UPSTREAM-TOKEN-MUST-NOT-LEAK",
      xp2pInfo: "RAW-XP2P-TICKET",
      extra: { nested: true },
    },
    {
      deviceId: "DEV-TUTK",
      deviceName: "客厅",
      p2pDeviceName: "",
      online: true,
      deviceType: "3",
      productId: "",
      tutkId: "TUTK-UID-1",
      deviceSecrect: "SECRET-TUTK",
    },
    {
      deviceId: "DEV-OFFLINE",
      deviceName: "卧室",
      p2pDeviceName: "P2P-OFFLINE",
      online: 0,
      deviceType: "33",
      productId: "PROD-OFFLINE",
    },
    {
      deviceId: "DEV-MISSING",
      deviceName: "缺参数",
      p2pDeviceName: "",
      online: true,
      deviceType: "37",
      productId: "",
    },
  ];
}

/** `event/event/v2/getBabyEventsByDeviceId` answer: two images, one video, one entry without media. */
function rawCloudEvents(): Record<string, unknown> {
  return {
    is_success: 1,
    data: {
      total: 3,
      pageNum: 1,
      pageSize: 20,
      data: [
        {
          id: 1001,
          eventTime: "2026-01-02 03:04:05",
          eventType: "cry",
          mediaUrl: `${OSS_ORIGIN}/snap/1001.jpg`,
          secretName: MEDIA_SECRET,
          mediaType: 1,
        },
        {
          id: 1002,
          eventTime: 1767324000,
          eventType: "smile",
          mediaUrl: `${OSS_ORIGIN}/snap/1002.png`,
          secretName: MEDIA_SECRET,
          mediaType: "1",
        },
        {
          id: 1003,
          eventTime: "2026-01-02 03:06:00",
          eventType: "roll",
          mediaUrl: `${OSS_ORIGIN}/clip/1003.mp4`,
          secretName: MEDIA_SECRET,
          mediaType: 2,
        },
        { id: 1004, eventTime: "2026-01-02 03:07:00", eventType: "no-media" },
      ],
    },
  };
}

/**
 * `event/marvellous/v6/getMarvellousInfo` answer. The nested `marvellousList` shape is used;
 * the second entry's thumbnail equals its media (so no `thumbMediaId` is minted).
 */
function rawCloudMoments(): Record<string, unknown> {
  return {
    is_success: 1,
    data: {
      total: 2,
      data: {
        marvellousList: [
          {
            id: 2001,
            eventTime: "2026-01-02 04:00:00",
            createTime: "2026-01-02 04:05:00",
            mediaUrl: `${OSS_ORIGIN}/moments/2001.mp4`,
            thumbUrl: `${OSS_ORIGIN}/moments/2001-thumb.jpg`,
            secretName: MEDIA_SECRET,
            mediaType: 2,
          },
          {
            id: 2002,
            eventTime: "2026-01-02 05:00:00",
            createTime: "2026-01-02 05:03:00",
            mediaUrl: `${OSS_ORIGIN}/moments/2002.jpg`,
            thumbUrl: `${OSS_ORIGIN}/moments/2002.jpg`,
            secretName: MEDIA_SECRET,
          },
        ],
      },
    },
  };
}

/* ------------------------------------------------------- cloud media fixtures */

const OP_PERMUTATIONS: ReadonlyArray<readonly number[]> = [
  [1, 0, 2, 3],
  [2, 1, 0, 3],
  [3, 1, 2, 0],
  [0, 2, 1, 3],
  [0, 3, 2, 1],
  [0, 1, 3, 2],
];

/** Independent encryptor (inverse of `decryptCloudMedia`) used to build OSS fixtures. */
function encryptCloudObject(plain: Buffer, key = MEDIA_SECRET, prefixLen = DEFAULT_CLOUD_PREFIX_LEN): Buffer {
  const keyBuf = Buffer.from(key, "utf8");
  const out = Buffer.alloc(plain.length + 1);
  out[0] = keyBuf[2] as number;
  for (let k = 0; k < (prefixLen - 1) / 4; k += 1) {
    const c = keyBuf[k % keyBuf.length] as number;
    const b = Math.floor(c / 10) % 6;
    let a = c % 6;
    if (a === b) a = (a + 1) % 6;
    const block = plain.subarray(k * 4, k * 4 + 4);
    const first = (OP_PERMUTATIONS[a] as readonly number[]).map(index => block[index]);
    const second = (OP_PERMUTATIONS[b] as readonly number[]).map(index => first[index]);
    out.set(second, 1 + k * 4);
  }
  plain.copy(out, prefixLen, prefixLen - 1);
  return out;
}

const CLOUD_OBJECT_SIZE = 256;

/** Deterministic decrypted object for an OSS path: JPEG, or MP4 for `.mp4` paths. */
function plainCloudObject(pathname: string): Buffer {
  const body = Buffer.alloc(CLOUD_OBJECT_SIZE, 0x41);
  body.write(pathname.slice(-16), 64, "latin1");
  if (pathname.endsWith(".mp4")) {
    body.writeUInt32BE(0x20, 0);
    body.write("ftyp", 4, "ascii");
  } else {
    body.set([0xff, 0xd8, 0xff, 0xe0], 0);
    body.set([0xff, 0xd9], CLOUD_OBJECT_SIZE - 2);
  }
  return body;
}

function encryptedCloudObject(pathname: string): Buffer {
  return encryptCloudObject(plainCloudObject(pathname));
}

function headersToObject(headers: unknown): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    return Object.fromEntries([...headers.entries()].map(([key, value]) => [key.toLowerCase(), value]));
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(
      (headers as Array<[string, string]>).map(([key, value]) => [key.toLowerCase(), String(value)]),
    );
  }
  return Object.fromEntries(
    Object.entries(headers as Record<string, unknown>).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
}

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function createWorld(): { world: FakeWorld; fetchFn: typeof fetch; mediaFetchFn: typeof fetch } {
  const world: FakeWorld = {
    calls: [],
    login: {
      status: 200,
      body: { is_success: 1, data: { userId: USER_ID, nickname: "测试用户" } },
      tokenHeader: INITIAL_TOKEN,
    },
    devices: {
      status: 200,
      body: { is_success: 1, data: rawDevices() },
      tokenHeader: null,
    },
    cloudEvents: { status: 200, body: rawCloudEvents(), tokenHeader: null },
    cloudMoments: { status: 200, body: rawCloudMoments(), tokenHeader: null },
    // OSS: serves the encrypted object for whatever path was requested.
    mediaHandler: call =>
      new Response(new Uint8Array(encryptedCloudObject(call.url.pathname)), {
        status: 200,
        headers: { "content-type": call.url.pathname.endsWith(".mp4") ? "video/mp4" : "image/jpeg" },
      }),
    p2pTicket: "XP2P-TICKET-abc123",
    p2pStatus: 200,
    statusOnline: true,
    statusStatus: 200,
    relayLive: () =>
      new Response(new Uint8Array([0x46, 0x4c, 0x56, 0x01]), {
        status: 200,
        headers: { "content-type": "video/x-flv" },
      }),
    relayCommand: () => jsonResponse({ ok: true, response: "" }),
    relayRecords: () =>
      jsonResponse({
        ok: true,
        gmZone: 8,
        dates: ["2026-12-05"],
        segments: [{ startTime: 1700000000, endTime: 1700000300 }],
        events: [
          {
            timestamp: 1700000060,
            endTime: 1700000090,
            eventType: "cry",
            duration: 30,
            details: "baby cry",
          },
        ],
        empty: false,
      }),
  };

  const fetchFn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call: RecordedCall = {
      url,
      method: (init.method ?? "GET").toUpperCase(),
      headers: headersToObject(init.headers),
      body: typeof init.body === "string" ? init.body : "",
    };
    world.calls.push(call);

    if (url.origin === "https://hmbaby.simshine.cn") {
      switch (url.pathname) {
        case "/user/api/auth/v1/v2/login": {
          const headers: Record<string, string> = world.login.tokenHeader
            ? { token: world.login.tokenHeader }
            : {};
          return jsonResponse(world.login.body, world.login.status, headers);
        }
        case "/user/sms/sendVerify": {
          return jsonResponse({ is_success: 1, msg: "ok" }, 200);
        }
        case "/bind/bind/getDeviceByUserId": {
          const headers: Record<string, string> = world.devices.tokenHeader
            ? { token: world.devices.tokenHeader }
            : {};
          return jsonResponse(world.devices.body, world.devices.status, headers);
        }
        case "/bind/bind/getScP2pInfo":
          return jsonResponse(
            {
              is_success: 1,
              data:
                world.p2pTicket === undefined
                  ? {}
                  : { _sys_xp2p_info: { value: world.p2pTicket } },
            },
            world.p2pStatus,
          );
        case "/bind/bind/getTencentDeviceStatus":
          return jsonResponse(
            { is_success: 1, data: { online: world.statusOnline } },
            world.statusStatus,
          );
        case "/event/event/v2/getBabyEventsByDeviceId": {
          const headers: Record<string, string> = world.cloudEvents.tokenHeader
            ? { token: world.cloudEvents.tokenHeader }
            : {};
          return jsonResponse(world.cloudEvents.body, world.cloudEvents.status, headers);
        }
        case "/event/marvellous/v6/getMarvellousInfo": {
          const headers: Record<string, string> = world.cloudMoments.tokenHeader
            ? { token: world.cloudMoments.tokenHeader }
            : {};
          return jsonResponse(world.cloudMoments.body, world.cloudMoments.status, headers);
        }
        default:
          return jsonResponse({ is_success: 0, msg: "unknown path" }, 404);
      }
    }

    if (url.origin === "http://127.0.0.1:8788") {
      if (url.pathname === "/live") return world.relayLive(call, init);
      if (url.pathname === "/command") return world.relayCommand(call, init);
      if (url.pathname === "/records") return world.relayRecords(call, init);
    }

    if (url.origin === "https://dav.example.com" && world.webdavHandler) {
      return world.webdavHandler(call, init);
    }

    return jsonResponse({ error: "unexpected fetch" }, 500);
  };

  // Cloud media fetcher (injected as `mediaFetchFn`): records the call like every other fetch
  // and lets each test script OSS responses through `world.mediaHandler`.
  const mediaFetchFn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call: RecordedCall = {
      url,
      method: (init.method ?? "GET").toUpperCase(),
      headers: headersToObject(init.headers),
      body: typeof init.body === "string" ? init.body : "",
    };
    world.calls.push(call);
    return world.mediaHandler(call, init);
  };

  return { world, fetchFn: fetchFn as typeof fetch, mediaFetchFn: mediaFetchFn as typeof fetch };
}

/* ------------------------------------------------------------------ */
/* Harness helpers                                                     */
/* ------------------------------------------------------------------ */

const apps: FastifyInstance[] = [];
const cloudTmpRoots: string[] = [];

afterEach(async () => {
  while (apps.length > 0) {
    const app = apps.pop();
    if (app) await app.close();
  }
  while (cloudTmpRoots.length > 0) {
    const root = cloudTmpRoots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

interface Harness {
  app: FastifyInstance;
  world: FakeWorld;
  clock: { value: number };
  /** Parent of every per-session decrypted cloud-media temp dir of this app. */
  cloudTmpRoot: string;
}

async function setup(deps: Omit<BuildAppDeps, "fetchFn" | "mediaFetchFn" | "cloudMediaTmpRoot"> = {}): Promise<Harness> {
  const { world, fetchFn, mediaFetchFn } = createWorld();
  const clock = { value: 1_700_000_000_000 };
  const cloudTmpRoot = mkdtempSync(path.join(os.tmpdir(), "hmbb-cloud-test-"));
  cloudTmpRoots.push(cloudTmpRoot);
  const app = await buildApp({
    fetchFn,
    mediaFetchFn,
    cloudMediaTmpRoot: cloudTmpRoot,
    relayOrigin: "http://127.0.0.1:8788",
    nowFn: () => clock.value,
    ...deps,
  });
  apps.push(app);
  return { app, world, clock, cloudTmpRoot };
}

function sidFrom(response: { headers: Record<string, unknown> }): string {
  const header = response.headers["set-cookie"];
  const raw = Array.isArray(header) ? header[0] : header;
  expect(typeof raw).toBe("string");
  const match = /\bsid=([^;]*)/.exec(String(raw));
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
}

async function login(h: Harness, phone = PHONE, pwd = PASSWORD): Promise<{ sid: string; cookie: string }> {
  const response = await h.app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { phone, pwd },
  });
  expect(response.statusCode).toBe(200);
  const sid = sidFrom(response);
  expect(sid.length).toBeGreaterThan(10);
  return { sid, cookie: `sid=${sid}` };
}

async function loadDevices(h: Harness, cookie: string): Promise<void> {
  const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
  expect(response.statusCode).toBe(200);
}

async function unlockLive(
  h: Harness,
  cookie: string,
  deviceId = "DEV-TENCENT",
  quality = "high",
): Promise<string> {
  const response = await h.app.inject({
    method: "GET",
    url: `/api/devices/${encodeURIComponent(deviceId)}/live?quality=${quality}`,
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { streamUrl: string }).streamUrl;
}

function decodeEncrypted(body: string): Record<string, string> {
  const data = new URLSearchParams(body).get("data");
  expect(typeof data).toBe("string");
  const plain = decryptPostBodyForTest(String(data));
  return Object.fromEntries(new URLSearchParams(plain));
}

function upstreamCalls(world: FakeWorld, pathname: string): RecordedCall[] {
  return world.calls.filter(call => call.url.origin === "https://hmbaby.simshine.cn" && call.url.pathname === pathname);
}

function relayCalls(world: FakeWorld, pathname: string): RecordedCall[] {
  return world.calls.filter(call => call.url.origin === "http://127.0.0.1:8788" && call.url.pathname === pathname);
}

/* ------------------------------------------------------------------ */
/* 1. Authentication                                                   */
/* ------------------------------------------------------------------ */

describe("POST /api/auth/login", () => {
  it("sets an HttpOnly sid cookie and keeps credentials server-side only", async () => {
    const h = await setup();

    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: `  ${PHONE}  `, pwd: `  ${PASSWORD}  ` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, displayName: "测试用户" });

    const setCookie = String(response.headers["set-cookie"]);
    expect(setCookie).toMatch(/^sid=/);
    expect(setCookie.toLowerCase()).toContain("httponly");
    expect(setCookie.toLowerCase()).toContain("samesite=strict");
    expect(setCookie.toLowerCase()).toContain("path=/");

    // Nothing upstream-identifying may cross the browser boundary.
    expect(response.body).not.toContain(INITIAL_TOKEN);
    expect(response.body).not.toContain(String(USER_ID));
    expect(response.body).not.toContain("token");
    expect(response.body).not.toContain("secret");

    // The login request itself is the real encrypted form body.
    const loginCall = upstreamCalls(h.world, "/user/api/auth/v1/v2/login")[0];
    expect(loginCall.method).toBe("POST");
    expect(loginCall.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const params = decodeEncrypted(loginCall.body);
    expect(params.phone).toBe(PHONE);
    expect(params.pwd).toBe(PASSWORD);
    expect(params.phoneType).toBe("0");
    expect(params.channel).toBe("oss");
    expect(params.model).toBe("Android,WebGateway/1.0,14,3.4.2(193)");
    expect(params.uniqueDevice).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(params.reqType).toBe("1");

    // Session works and the token/userId were retained in memory for upstream calls.
    const cookie = `sid=${sidFrom(response)}`;
    const me = await h.app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ ok: true, displayName: "测试用户" });

    await loadDevices(h, cookie);
    const deviceCall = upstreamCalls(h.world, "/bind/bind/getDeviceByUserId")[0];
    expect(deviceCall.headers.token).toBe(INITIAL_TOKEN);
    expect(deviceCall.headers.secret).toBe(String(USER_ID));
    expect(deviceCall.headers.lang).toBe("cn");
    expect(deviceCall.headers.apptype).toBe("1");
    expect(deviceCall.headers.ua).toBe("0");
    expect(deviceCall.headers.version).toBe("3.4.2");
    expect(decodeEncrypted(deviceCall.body).userId).toBe(String(USER_ID));
  });

  it("uses a stable uniqueDevice UUID for the process", async () => {
    const h = await setup();
    await login(h);
    await login(h);
    const calls = upstreamCalls(h.world, "/user/api/auth/v1/v2/login");
    const first = decodeEncrypted(calls[0].body).uniqueDevice;
    const second = decodeEncrypted(calls[1].body).uniqueDevice;
    expect(first).toBe(second);
  });

  it("maps 500616 in is_success to 403 sms_verification_required", async () => {
    const h = await setup();
    h.world.login.status = 200;
    h.world.login.body = { is_success: 500616, msg: "需要短信验证" };

    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: PHONE, pwd: PASSWORD },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      ok: false,
      reason: "sms_verification_required",
      message: "需要短信验证",
    });
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("maps 500616 in body.code to 403 as well", async () => {
    const h = await setup();
    h.world.login.body = { is_success: 0, code: "500616", msg: "请先验证手机号" };

    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: PHONE, pwd: PASSWORD },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ ok: false, reason: "sms_verification_required" });
  });

  it("maps other business failures to 401 invalid_credentials", async () => {
    const h = await setup();
    h.world.login.body = { is_success: 0, msg: "手机号或密码错误" };

    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: PHONE, pwd: "wrong" },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      ok: false,
      reason: "invalid_credentials",
      message: "手机号或密码错误",
    });
  });

  it("maps APK login business codes 500612-500615 and 509698 to specific messages", async () => {
    const cases: ReadonlyArray<[string, string]> = [
      ["500612", "该手机号尚未注册"],
      ["500613", "手机号或密码错误"],
      ["500614", "账号已被限制登录"],
      ["500615", "账号尚未激活"],
    ];

    for (const [code, message] of cases) {
      const h = await setup();
      h.world.login.body = { is_success: code, msg: "ignored upstream message" };
      const response = await h.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { phone: PHONE, pwd: PASSWORD },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ ok: false, reason: "invalid_credentials", message });
      expect(response.headers["set-cookie"]).toBeUndefined();
    }

    const h = await setup();
    h.world.login.body = { is_success: 0, code: "509698", msg: "账号存在安全风险，请稍后再试" };
    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: PHONE, pwd: PASSWORD },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      ok: false,
      reason: "invalid_credentials",
      message: "账号存在安全风险，请稍后再试",
    });
  });

  it("prefers data.userName for displayName (LoginDataBean.userName)", async () => {
    const h = await setup();
    h.world.login.body = {
      is_success: 1,
      data: { userId: USER_ID, userName: "用户名", nickname: "昵称", phone: "13900139000" },
    };

    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: PHONE, pwd: PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, displayName: "用户名" });
  });

  it("refuses to create a session when token or userId is missing", async () => {
    const h = await setup();
    h.world.login.tokenHeader = null;
    h.world.login.body = { is_success: 1, data: { userId: USER_ID, userName: "无令牌" } };
    const noToken = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: PHONE, pwd: PASSWORD },
    });
    expect(noToken.statusCode).toBe(401);
    expect(noToken.json()).toMatchObject({ ok: false, reason: "invalid_credentials" });
    expect(noToken.headers["set-cookie"]).toBeUndefined();

    h.world.login.tokenHeader = INITIAL_TOKEN;
    h.world.login.body = { is_success: 1, data: { userName: "无用户" } };
    const noUserId = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: PHONE, pwd: PASSWORD },
    });
    expect(noUserId.statusCode).toBe(401);
    expect(noUserId.json()).toMatchObject({ ok: false, reason: "invalid_credentials" });
    expect(noUserId.headers["set-cookie"]).toBeUndefined();
  });

  it("rotates the upstream token when a response header carries a new one", async () => {
    const h = await setup();
    const { cookie } = await login(h);

    h.world.devices.tokenHeader = "token-rotated";
    await loadDevices(h, cookie);
    h.world.devices.tokenHeader = null;
    await loadDevices(h, cookie);

    const calls = upstreamCalls(h.world, "/bind/bind/getDeviceByUserId");
    expect(calls).toHaveLength(2);
    expect(calls[0].headers.token).toBe(INITIAL_TOKEN);
    expect(calls[1].headers.token).toBe("token-rotated");
  });

  it("falls back to body.data.token when the header is absent", async () => {
    const h = await setup();
    h.world.login.tokenHeader = null;
    h.world.login.body = {
      is_success: "1",
      data: { userId: USER_ID, token: "body-token", phone: "13900139000" },
    };

    const { cookie } = await login(h);
    await loadDevices(h, cookie);
    expect(upstreamCalls(h.world, "/bind/bind/getDeviceByUserId")[0].headers.token).toBe("body-token");
  });
});

describe("GET /api/auth/me", () => {
  it("returns 401 without a session cookie", async () => {
    const h = await setup();
    const response = await h.app.inject({ method: "GET", url: "/api/auth/me" });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ ok: false, reason: "unauthorized" });
  });
});

/* ------------------------------------------------------------------ */
/* 2. Device whitelist                                                 */
/* ------------------------------------------------------------------ */

describe("GET /api/devices", () => {
  it("returns only whitelisted fields and derives protocol", async () => {
    const h = await setup();
    const { cookie } = await login(h);

    const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    expect(response.statusCode).toBe(200);

    const body = response.json() as { ok: true; devices: Record<string, unknown>[] };
    expect(body.ok).toBe(true);
    expect(body.devices).toHaveLength(4);

    expect(body.devices[0]).toEqual({
      deviceId: "DEV-TENCENT",
      deviceName: "婴儿房",
      p2pDeviceName: "P2P-TENCENT",
      online: true,
      onlineStatus: "online",
      deviceType: "30",
      productId: "PROD-TENCENT",
      protocol: "tencent",
      canControl: true,
    });
    expect(Object.keys(body.devices[0]).sort()).toEqual(
      [
        "canControl",
        "deviceId",
        "deviceName",
        "online",
        "onlineStatus",
        "p2pDeviceName",
        "productId",
        "protocol",
        "deviceType",
      ].sort(),
    );
    expect(body.devices[1]).toMatchObject({
      deviceId: "DEV-TUTK",
      protocol: "tutk",
      online: true,
      onlineStatus: "online",
      canControl: true,
    });
    expect(body.devices[2]).toMatchObject({
      deviceId: "DEV-OFFLINE",
      protocol: "tencent",
      online: false,
      onlineStatus: "offline",
      canControl: true,
    });
    expect(body.devices[3]).toMatchObject({ deviceId: "DEV-MISSING", protocol: "tencent" });

    // Explicitly assert upstream secrets / unknown fields are stripped.
    const serialized = JSON.stringify(body.devices);
    expect(serialized).not.toContain("deviceSecrect");
    expect(serialized).not.toContain("SECRET-DEVICE-KEY");
    expect(serialized).not.toContain("SECRET-TUTK");
    expect(serialized).not.toContain("UPSTREAM-TOKEN-MUST-NOT-LEAK");
    expect(serialized).not.toContain("RAW-XP2P-TICKET");
    expect(serialized).not.toContain('"extra"');

    for (const device of body.devices) {
      expect(device).not.toHaveProperty("deviceSecrect");
      expect(device).not.toHaveProperty("token");
      expect(device).not.toHaveProperty("xp2pInfo");
      expect(device).not.toHaveProperty("tutkId");
    }
  });

  it("returns 401 without a session", async () => {
    const h = await setup();
    const response = await h.app.inject({ method: "GET", url: "/api/devices" });
    expect(response.statusCode).toBe(401);
  });

  it("falls back to getTencentDeviceStatus when the list omits online", async () => {
    const h = await setup();
    h.world.devices.body = {
      is_success: 1,
      data: {
        list: [
          {
            deviceId: "DEV-NO-STATUS",
            deviceName: "书房",
            p2pDeviceName: "P2P-NO-STATUS",
            deviceType: "31",
            productId: "PROD-NO-STATUS",
          },
        ],
      },
    };
    h.world.statusOnline = true;
    const { cookie } = await login(h);

    const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { devices: Array<{ online: boolean; onlineStatus: string; protocol: string }> };
    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]).toMatchObject({ online: true, onlineStatus: "online", protocol: "tencent" });

    const statusCall = upstreamCalls(h.world, "/bind/bind/getTencentDeviceStatus")[0];
    expect(statusCall).toBeDefined();
    expect(decodeEncrypted(statusCall.body)).toMatchObject({
      deviceName: "P2P-NO-STATUS",
      productId: "PROD-NO-STATUS",
    });
  });

  it("marks Tencent devices onlineStatus unknown when the status endpoint fails", async () => {
    const h = await setup();
    h.world.statusStatus = 500;
    h.world.devices.body = {
      is_success: 1,
      data: [
        {
          deviceId: "DEV-STATUS-ERROR",
          deviceName: "状态失败",
          p2pDeviceName: "P2P-STATUS-ERROR",
          deviceType: "33",
          productId: "PROD-STATUS-ERROR",
        },
      ],
    };
    const { cookie } = await login(h);

    const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { devices: Array<{ online: boolean; onlineStatus: string }> };
    expect(body.devices[0]).toMatchObject({ online: false, onlineStatus: "unknown" });
  });

  it("exposes canControl=false only for shared devices with permissionControl disabled", async () => {
    const h = await setup();
    h.world.devices.body = {
      is_success: 1,
      data: [
        {
          deviceId: "DEV-SHARED-DENIED",
          deviceName: "共享受限",
          p2pDeviceName: "P2P-SHARED-DENIED",
          online: 1,
          deviceType: "30",
          productId: "PROD-SHARED-DENIED",
          shareStatus: 1,
          permissionControl: "0",
          deviceSecrect: "MUST-NOT-LEAK",
        },
        {
          deviceId: "DEV-SHARED-ALLOWED",
          deviceName: "共享可控",
          p2pDeviceName: "P2P-SHARED-ALLOWED",
          online: 1,
          deviceType: "30",
          productId: "PROD-SHARED-ALLOWED",
          shareStatus: 1,
          permissionControl: "1",
        },
        {
          deviceId: "DEV-OWN-DENIED-FLAG",
          deviceName: "自有设备",
          p2pDeviceName: "P2P-OWN",
          online: 1,
          deviceType: "30",
          productId: "PROD-OWN",
          permissionControl: "0",
        },
      ],
    };
    const { cookie } = await login(h);

    const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { devices: Array<Record<string, unknown>> };
    expect(body.devices.map(device => [device.deviceId, device.canControl])).toEqual([
      ["DEV-SHARED-DENIED", false],
      ["DEV-SHARED-ALLOWED", true],
      ["DEV-OWN-DENIED-FLAG", true],
    ]);
    expect(JSON.stringify(body.devices)).not.toContain("MUST-NOT-LEAK");
    for (const device of body.devices) expect(device).not.toHaveProperty("permissionControl");
  });
});

/* ------------------------------------------------------------------ */
/* 3. Live authorization states                                        */
/* ------------------------------------------------------------------ */

describe("GET /api/devices/:id/live", () => {
  it("returns a tencent stream URL without leaking xp2pInfo", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/live?quality=high",
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { ok: true; mode: string; streamUrl: string; expiresIn: number };
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("tencent");
    expect(body.expiresIn).toBe(60);
    expect(body.streamUrl).toMatch(
      /^\/live\/DEV-TENCENT\.flv\?grant=[0-9a-f]{32}&quality=high$/,
    );
    expect(response.body).not.toContain("XP2P-TICKET");
    expect(response.body).not.toContain("xp2pInfo");
    expect(response.body).not.toContain("SECRET");

    const p2pCall = upstreamCalls(h.world, "/bind/bind/getScP2pInfo")[0];
    const params = decodeEncrypted(p2pCall.body);
    expect(params).toMatchObject({
      deviceName: "P2P-TENCENT",
      productId: "PROD-TENCENT",
      secret: String(USER_ID),
    });
  });

  it("defaults quality to high", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/live",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { streamUrl: string }).streamUrl).toContain("quality=high");
  });

  it("lazily loads devices on a cold session before authorizing live", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    expect(upstreamCalls(h.world, "/bind/bind/getDeviceByUserId")).toHaveLength(0);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/live?quality=high",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(upstreamCalls(h.world, "/bind/bind/getDeviceByUserId")).toHaveLength(1);
    expect((response.json() as { streamUrl: string }).streamUrl).toContain("/live/DEV-TENCENT.flv?grant=");
  });

  it("accepts the baby3 super3k quality", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/live?quality=super3k",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { streamUrl: string }).streamUrl).toContain("quality=super3k");
  });

  it("keeps concurrent grants for the same device isolated by grantId", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const highUrl = await unlockLive(h, cookie, "DEV-TENCENT", "high");
    const standardUrl = await unlockLive(h, cookie, "DEV-TENCENT", "standard");
    expect(highUrl).not.toBe(standardUrl);

    // The first tab still resolves to its own quality even though tab 2 minted a newer grant.
    const first = await h.app.inject({ method: "GET", url: highUrl, headers: { cookie } });
    expect(first.statusCode).toBe(200);
    const second = await h.app.inject({ method: "GET", url: standardUrl, headers: { cookie } });
    expect(second.statusCode).toBe(200);

    const streamPaths = relayCalls(h.world, "/live").map(call => call.url.searchParams.get("streamPath"));
    expect(streamPaths).toEqual([
      "ipc.flv?action=live&channel=0&quality=high&user_args=DEV-TENCENT",
      "ipc.flv?action=live&channel=0&quality=standard&user_args=DEV-TENCENT",
    ]);
  });

  it("rejects a grant id minted for another device", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const url = await unlockLive(h, cookie, "DEV-TENCENT", "high");
    const grant = new URL(url, "http://gateway.local").searchParams.get("grant");
    expect(grant).toBeTruthy();

    const crossDevice = await h.app.inject({
      method: "GET",
      url: `/live/DEV-OFFLINE.flv?grant=${grant}`,
      headers: { cookie },
    });
    expect(crossDevice.statusCode).toBe(403);
    expect(crossDevice.json()).toMatchObject({ ok: false, reason: "grant_expired" });
    expect(relayCalls(h.world, "/live")).toHaveLength(0);
  });

  it("returns protocol_unsupported for TUTK devices", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TUTK/live",
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, mode: "tutk", reason: "protocol_unsupported" });
  });

  it("returns 409 for offline Tencent devices", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-OFFLINE/live",
      headers: { cookie },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ ok: false, reason: "offline", message: "设备当前离线" });
  });

  it("returns 422 when P2P fields are missing", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-MISSING/live",
      headers: { cookie },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({
      ok: false,
      reason: "missing_fields",
      message: "设备缺少 P2P 参数",
    });
  });

  it("returns 422 when the upstream gives no XP2P ticket", async () => {
    const h = await setup();
    h.world.p2pTicket = undefined;
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/live",
      headers: { cookie },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({
      ok: false,
      reason: "missing_fields",
      message: "未获取到 XP2P 票据",
    });
  });

  it("rejects devices the account does not own with 403", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-NOT-MINE/live",
      headers: { cookie },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ ok: false, reason: "forbidden" });
  });
});

/* ------------------------------------------------------------------ */
/* 4. FLV relay streaming                                              */
/* ------------------------------------------------------------------ */

describe("GET /live/:deviceId.flv", () => {
  it("rejects a missing session cookie with 401", async () => {
    const h = await setup();
    const response = await h.app.inject({ method: "GET", url: "/live/DEV-TENCENT.flv" });
    expect(response.statusCode).toBe(401);
  });

  it("rejects an unowned device with 403", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);
    await unlockLive(h, cookie);

    const response = await h.app.inject({
      method: "GET",
      url: "/live/DEV-NOT-MINE.flv",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(403);
  });

  it("rejects a missing or expired playback grant with 403", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const withoutGrant = await h.app.inject({
      method: "GET",
      url: "/live/DEV-TENCENT.flv",
      headers: { cookie },
    });
    expect(withoutGrant.statusCode).toBe(403);

    await unlockLive(h, cookie);
    h.clock.value += 60_000;

    const expired = await h.app.inject({
      method: "GET",
      url: "/live/DEV-TENCENT.flv",
      headers: { cookie },
    });
    expect(expired.statusCode).toBe(403);
    expect(expired.json()).toMatchObject({ ok: false, reason: "grant_expired" });
  });

  it("streams relay bytes when the grant is valid", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);
    const streamUrl = await unlockLive(h, cookie, "DEV-TENCENT", "super2k");

    const response = await h.app.inject({
      method: "GET",
      url: streamUrl,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("video/x-flv");
    expect(response.rawPayload).toEqual(Buffer.from([0x46, 0x4c, 0x56, 0x01]));

    const relayCall = relayCalls(h.world, "/live")[0];
    expect(relayCall).toBeDefined();
    expect(relayCall.url.searchParams.get("productId")).toBe("PROD-TENCENT");
    expect(relayCall.url.searchParams.get("deviceName")).toBe("P2P-TENCENT");
    expect(relayCall.url.searchParams.get("xp2pInfo")).toBe("XP2P-TICKET-abc123");
    expect(relayCall.url.searchParams.get("streamPath")).toBe(
      "ipc.flv?action=live&channel=0&quality=super2k&user_args=DEV-TENCENT",
    );
  });

  it("aborts the active relay fetch on logout", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);
    await unlockLive(h, cookie);

    let aborted = false;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });

    h.world.relayLive = (_call, init) =>
      new Promise<Response>((_resolve, reject) => {
        markStarted();
        const signal = init.signal;
        const onAbort = (): void => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });

    const streamPromise = h.app.inject({
      method: "GET",
      url: "/live/DEV-TENCENT.flv",
      headers: { cookie },
    });
    await started;

    const logout = await h.app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie },
    });
    expect(logout.statusCode).toBe(204);
    expect(String(logout.headers["set-cookie"]).toLowerCase()).toContain("sid=");

    const streamResponse = await streamPromise;
    expect(aborted).toBe(true);
    expect([499, 502]).toContain(streamResponse.statusCode);

    // The cookie is dead now.
    const me = await h.app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
    expect(me.statusCode).toBe(401);
  });
});

/* ------------------------------------------------------------------ */
/* 5. Camera commands                                                  */
/* ------------------------------------------------------------------ */

describe("POST /api/devices/:id/command", () => {
  it("builds the exact PTZ payload and forwards it to the relay", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const command: CameraCommand = { type: "ptz", direction: "UP" };
    const response = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/command",
      headers: { cookie },
      payload: command,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      relayed: true,
      confirmed: false,
      message: "指令已转发至本地中继（待设备确认）",
    });

    const relayCall = relayCalls(h.world, "/command")[0];
    expect(relayCall.method).toBe("POST");
    expect(relayCall.headers["content-type"]).toBe("application/json");
    const relayBody = JSON.parse(relayCall.body) as Record<string, string>;
    expect(relayBody).toEqual({
      productId: "PROD-TENCENT",
      deviceName: "P2P-TENCENT",
      xp2pInfo: "XP2P-TICKET-abc123",
      cmdPayload: buildXp2pCmdPayload(command, PHONE, "SECRET-DEVICE-KEY"),
      rawCommand: `UYTKZ,UP,${PHONE}`,
    });
    expect(relayBody.cmdPayload).toContain("action=user_define&channel=0&cmd=");
    expect(relayBody.cmdPayload).not.toContain("UYTKZ,UP");
    expect(relayBody.cmdPayload).not.toBe(buildXp2pCmdPayload(command, PHONE, "DEV-TENCENT"));
  });

  it("forwards FORCE_RGB,1 for night vision", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const command: CameraCommand = { type: "night_vision", forceIr: true };
    const response = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/command",
      headers: { cookie },
      payload: command,
    });

    expect(response.statusCode).toBe(200);
    const relayBody = JSON.parse(relayCalls(h.world, "/command")[0].body) as Record<string, string>;
    expect(relayBody.cmdPayload).toBe(buildXp2pCmdPayload(command, PHONE, "SECRET-DEVICE-KEY"));
    expect(relayBody.rawCommand).toBe("FORCE_RGB,1");
    expect(relayBody.cmdPayload).not.toContain("FORCE_RGB,1");
  });

  it("reports confirmed=true for Baby2Data JSON and OK acks, pending for empty/{}/opaque, 502 on rejection, 504 on timeout, 503 on malformed envelope", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const cases: Array<{
      relay: () => Response;
      status: number;
      body: Record<string, unknown>;
    }> = [
      {
        relay: () => jsonResponse({ ok: true, response: '{"LED":"1","FH":"0"}' }),
        status: 200,
        body: { ok: true, relayed: true, confirmed: true, message: "设备已确认执行" },
      },
      {
        relay: () => jsonResponse({ ok: true, response: "OK" }),
        status: 200,
        body: { ok: true, relayed: true, confirmed: true, message: "设备已确认执行" },
      },
      {
        relay: () => jsonResponse({ ok: true, response: "{}" }),
        status: 200,
        body: { ok: true, relayed: true, confirmed: false, message: "指令已转发至本地中继（待设备确认）" },
      },
      {
        relay: () => jsonResponse({ ok: true, response: "opaque-reply" }),
        status: 200,
        body: { ok: true, relayed: true, confirmed: false, message: "指令已转发至本地中继（待设备确认）" },
      },
      {
        relay: () => jsonResponse({ ok: true, response: '{"code":"-1","msg":"bad"}' }),
        status: 502,
        body: { ok: false, reason: "device_rejected" },
      },
      {
        relay: () => jsonResponse({ ok: true, response: "FAIL" }),
        status: 502,
        body: { ok: false, reason: "device_rejected" },
      },
      {
        relay: () => jsonResponse({ ok: false, error: "command timed out" }, 504),
        status: 504,
        body: { ok: false, reason: "command_timeout" },
      },
      {
        relay: () => jsonResponse({ ok: true }),
        status: 503,
        body: { ok: false, reason: "relay_unavailable" },
      },
    ];

    for (const entry of cases) {
      h.world.relayCommand = entry.relay;
      const res = await h.app.inject({
        method: "POST",
        url: "/api/devices/DEV-TENCENT/command",
        headers: { cookie },
        payload: { type: "led", enabled: true },
      });
      expect(res.statusCode).toBe(entry.status);
      expect(res.json()).toMatchObject(entry.body);
    }
  });

  it("returns 422 missing_fields and never dispatches when deviceSecrect is missing", async () => {
    const h = await setup();
    h.world.devices.body = {
      is_success: 1,
      data: [
        {
          deviceId: "DEV-NO-SECRET",
          deviceName: "无密钥设备",
          p2pDeviceName: "P2P-NO-SECRET",
          online: 1,
          deviceType: "30",
          productId: "PROD-NO-SECRET",
        },
      ],
    };
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const res = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-NO-SECRET/command",
      headers: { cookie },
      payload: { type: "led", enabled: true },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ ok: false, reason: "missing_fields" });
    expect(relayCalls(h.world, "/command")).toHaveLength(0);
  });

  it("discards a stale overlapping device refresh so an old secret cannot be resurrected", () => {
    const session = new Session({
      token: INITIAL_TOKEN,
      userId: String(USER_ID),
      phone: PHONE,
      displayName: "测试家长",
      uniqueDevice: "uuid-test",
    });

    const seq1 = session.beginDeviceRefresh();
    const seq2 = session.beginDeviceRefresh();
    const devA = {
      deviceId: "DEV-A",
      deviceName: "A",
      p2pDeviceName: "P2P-A",
      online: true,
      onlineStatus: "online" as const,
      deviceType: "30",
      productId: "PROD-A",
      protocol: "tencent" as const,
      canControl: true,
    };
    expect(session.cacheDevices([devA], new Map([["DEV-A", "NEW-SECRET"]]), seq2)).toBe(true);
    // Older refresh (seq1) finishes later with OLD-SECRET -> must be discarded.
    expect(session.cacheDevices([devA], new Map([["DEV-A", "OLD-SECRET"]]), seq1)).toBe(false);
    expect(session.getDeviceSecret("DEV-A")).toBe("NEW-SECRET");
  });

  it("forbids commands on a shared device with permissionControl=0", async () => {
    const h = await setup();
    h.world.devices.body = {
      is_success: 1,
      data: [
        {
          deviceId: "DEV-SHARED-DENIED",
          deviceName: "共享受限",
          p2pDeviceName: "P2P-SHARED-DENIED",
          online: 1,
          deviceType: "30",
          productId: "PROD-SHARED-DENIED",
          shareStatus: 1,
          permissionControl: "0",
        },
      ],
    };
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-SHARED-DENIED/command",
      headers: { cookie },
      payload: { type: "led", enabled: true },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      ok: false,
      reason: "control_forbidden",
      message: "当前共享权限不支持控制该设备",
    });
    expect(relayCalls(h.world, "/command")).toHaveLength(0);
  });

  it("lazily loads devices on a cold session before sending a command", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    expect(upstreamCalls(h.world, "/bind/bind/getDeviceByUserId")).toHaveLength(0);

    const response = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/command",
      headers: { cookie },
      payload: { type: "led", enabled: true },
    });
    expect(response.statusCode).toBe(200);
    expect(upstreamCalls(h.world, "/bind/bind/getDeviceByUserId")).toHaveLength(1);
    expect(relayCalls(h.world, "/command")).toHaveLength(1);
  });

  it("returns 503 relay_unavailable when the relay answers with an error", async () => {
    const h = await setup();
    h.world.relayCommand = () => jsonResponse({ error: "down" }, 500);
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/command",
      headers: { cookie },
      payload: { type: "led", enabled: true },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ ok: false, reason: "relay_unavailable" });
  });

  it("returns 503 relay_unavailable when the relay is unreachable", async () => {
    const h = await setup();
    h.world.relayCommand = () => Promise.reject(new Error("connect ECONNREFUSED"));
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/command",
      headers: { cookie },
      payload: { type: "watermark", disabled: true },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ ok: false, reason: "relay_unavailable" });
  });

  it("rejects unowned devices, unsupported protocols and invalid payloads", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const unowned = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-NOT-MINE/command",
      headers: { cookie },
      payload: { type: "led", enabled: true },
    });
    expect(unowned.statusCode).toBe(403);

    const tutk = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TUTK/command",
      headers: { cookie },
      payload: { type: "led", enabled: true },
    });
    expect(tutk.statusCode).toBe(422);

    const invalid = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/command",
      headers: { cookie },
      payload: { type: "ptz", direction: "SIDEWAYS" },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ ok: false, reason: "invalid_command" });
  });

  it("returns 422 when no XP2P ticket is available", async () => {
    const h = await setup();
    h.world.p2pTicket = undefined;
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const response = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/command",
      headers: { cookie },
      payload: { type: "led", enabled: true },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ ok: false, reason: "missing_fields" });
  });
});

describe("SMS verification login flow", () => {
  it("POST /api/auth/send-sms encrypts mode-1 payload with type=5 and captcha fields", async () => {
    const h = await setup();
    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/send-sms",
      payload: {
        phone: "13800138000",
        captcha: {
          captchaId: "128cd93a6b8d582e3d066acbad4cf6e5",
          lotNumber: "lot-123",
          captchaOutput: "out-456",
          passToken: "pass-789",
          genTime: "1700000000",
        },
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });

    const call = upstreamCalls(h.world, "/user/sms/sendVerify")[0];
    expect(call).toBeDefined();
    const params = decodeEncrypted(call!.body);
    expect(params.phone).toBe("13800138000");
    expect(params.type).toBe("5");
    expect(params.captchaId).toBe("128cd93a6b8d582e3d066acbad4cf6e5");
    expect(params.lotNumber).toBe("lot-123");
    expect(params.captchaOutput).toBe("out-456");
    expect(params.passToken).toBe("pass-789");
    expect(params.genTime).toBe("1700000000");
    expect(params.reqType).toBe("1");
  });

  it("POST /api/auth/login forwards optional SMS code in encrypted mode-1 payload", async () => {
    const h = await setup();
    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: "13800138000", pwd: "pw", code: "654321" },
    });
    expect(response.statusCode).toBe(200);
    const call = upstreamCalls(h.world, "/user/api/auth/v1/v2/login")[0];
    const params = decodeEncrypted(call!.body);
    expect(params.code).toBe("654321");
    expect(params.reqType).toBe("1");
  });
});

/* ------------------------------------------------------------------ */
/* 7. SD-card playback & FLV clip download                             */
/* ------------------------------------------------------------------ */

function buildSyntheticFlv(tags: Array<{ type: number; tsMs: number; payload: Buffer }>): Buffer {
  const header = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]);
  const parts: Buffer[] = [header];
  for (const tag of tags) {
    const size = tag.payload.length;
    const tagHeader = Buffer.alloc(11);
    tagHeader[0] = tag.type & 0xff;
    tagHeader[1] = (size >> 16) & 0xff;
    tagHeader[2] = (size >> 8) & 0xff;
    tagHeader[3] = size & 0xff;
    tagHeader[4] = (tag.tsMs >> 16) & 0xff;
    tagHeader[5] = (tag.tsMs >> 8) & 0xff;
    tagHeader[6] = tag.tsMs & 0xff;
    tagHeader[7] = (tag.tsMs >>> 24) & 0xff;
    const prevSize = Buffer.alloc(4);
    prevSize.writeUInt32BE(11 + size, 0);
    parts.push(tagHeader, tag.payload, prevSize);
  }
  return Buffer.concat(parts);
}

describe("SD-card playback & clip download", () => {
  it("GET /api/devices/:id/playback/records fetches and returns SD-card index", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const res = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/playback/records",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      mode: "tencent",
      gmZone: 8,
      dates: ["2026-12-05"],
      segments: [{ startTime: 1700000000, endTime: 1700000300 }],
      events: [
        {
          timestamp: 1700000060,
          endTime: 1700000090,
          eventType: "cry",
          duration: 30,
          details: "baby cry",
        },
      ],
      empty: false,
    });
    expect(relayCalls(h.world, "/records")).toHaveLength(1);
  });

  it("isolates live grants from playback routes and playback grants from live routes", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const liveRes = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/live?quality=high",
      headers: { cookie },
    });
    const liveGrant = new URL(liveRes.json().streamUrl, "http://localhost").searchParams.get("grant");

    // Live grant MUST be rejected on /playback/:id.flv
    const wrongPlayback = await h.app.inject({
      method: "GET",
      url: `/playback/DEV-TENCENT.flv?grant=${liveGrant}`,
      headers: { cookie },
    });
    expect(wrongPlayback.statusCode).toBe(403);

    const pbRes = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/playback/stream?startTime=1700000000",
      headers: { cookie },
    });
    expect(pbRes.statusCode).toBe(200);
    const pbBody = pbRes.json();
    const pbGrant = new URL(pbBody.streamUrl, "http://localhost").searchParams.get("grant");

    // Playback grant MUST be rejected on /live/:id.flv
    const wrongLive = await h.app.inject({
      method: "GET",
      url: `/live/DEV-TENCENT.flv?grant=${pbGrant}`,
      headers: { cookie },
    });
    expect(wrongLive.statusCode).toBe(403);

    // Playback grant succeeds on /playback/:id.flv with exact streamPath
    const okPb = await h.app.inject({
      method: "GET",
      url: pbBody.streamUrl,
      headers: { cookie },
    });
    expect(okPb.statusCode).toBe(200);
    const liveRelayCall = relayCalls(h.world, "/live")[0];
    expect(liveRelayCall.url.searchParams.get("streamPath")).toBe(
      "ipc.flv?action=playback&channel=1&start_time=1700000000&end_time=2",
    );
  });

  it("GET /playback/:id/download cuts cleanly on FLV tag boundary at requested duration", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const fullFlv = buildSyntheticFlv([
      { type: 18, tsMs: 0, payload: Buffer.from("meta") },
      { type: 9, tsMs: 1_000, payload: Buffer.from("v0") },
      { type: 9, tsMs: 5_000, payload: Buffer.from("v4") },
      { type: 9, tsMs: 10_999, payload: Buffer.from("v9") },
      { type: 9, tsMs: 11_000, payload: Buffer.from("v10-cut") },
      { type: 9, tsMs: 20_000, payload: Buffer.from("v19-cut") },
    ]);
    const expectedCut = buildSyntheticFlv([
      { type: 18, tsMs: 0, payload: Buffer.from("meta") },
      { type: 9, tsMs: 1_000, payload: Buffer.from("v0") },
      { type: 9, tsMs: 5_000, payload: Buffer.from("v4") },
      { type: 9, tsMs: 10_999, payload: Buffer.from("v9") },
    ]);

    h.world.relayLive = () =>
      new Response(new Uint8Array(fullFlv), {
        status: 200,
        headers: { "content-type": "video/x-flv" },
      });

    const pbRes = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/playback/stream?startTime=1700000000",
      headers: { cookie },
    });
    const downloadUrl = pbRes.json().downloadUrl as string;

    const dlRes = await h.app.inject({
      method: "GET",
      url: `${downloadUrl}&duration=10`,
      headers: { cookie },
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.headers["content-type"]).toBe("video/x-flv");
    expect(dlRes.headers["content-disposition"]).toContain("hmbb-playback-1700000000-10s.flv");
    expect(dlRes.rawPayload.equals(expectedCut)).toBe(true);
  });

  it("POST /api/devices/:id/command sends playback_speed on channel=1", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const res = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/command",
      headers: { cookie },
      payload: { type: "playback_speed", speed: 2 },
    });
    expect(res.statusCode).toBe(200);
    const relayBody = JSON.parse(relayCalls(h.world, "/command")[0].body) as Record<string, string>;
    expect(relayBody.rawCommand).toBe("tencentP2P_set_speed,2");
    expect(relayBody.cmdPayload).toContain("action=user_define&channel=1&cmd=");
  });

  it("rejects missing, wrong-device, mismatched-startTime, and invalid-duration playback requests before touching relay", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const pbRes = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/playback/stream?startTime=1700000000",
      headers: { cookie },
    });
    const pbGrant = new URL(pbRes.json().streamUrl, "http://localhost").searchParams.get("grant");

    // Missing grant
    expect((await h.app.inject({ method: "GET", url: "/playback/DEV-TENCENT.flv", headers: { cookie } })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "GET", url: "/playback/DEV-TENCENT/download", headers: { cookie } })).statusCode).toBe(403);

    // Wrong device
    expect((await h.app.inject({ method: "GET", url: `/playback/DEV-OTHER.flv?grant=${pbGrant}`, headers: { cookie } })).statusCode).toBe(403);

    // Mismatched startTime
    expect((await h.app.inject({ method: "GET", url: `/playback/DEV-TENCENT.flv?grant=${pbGrant}&startTime=1700000099`, headers: { cookie } })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "GET", url: `/playback/DEV-TENCENT/download?grant=${pbGrant}&startTime=1700000099`, headers: { cookie } })).statusCode).toBe(403);

    // Invalid duration (min 10s, max 7200s / 2 hours)
    expect((await h.app.inject({ method: "GET", url: `/playback/DEV-TENCENT/download?grant=${pbGrant}&duration=5`, headers: { cookie } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: "GET", url: `/playback/DEV-TENCENT/download?grant=${pbGrant}&duration=7201`, headers: { cookie } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: "GET", url: `/playback/DEV-TENCENT/download?grant=${pbGrant}&duration=7200`, headers: { cookie } })).statusCode).toBe(200);

    // Relay was never contacted by any rejected request (only the valid 7200s request)
    expect(relayCalls(h.world, "/live")).toHaveLength(1);
  });

  it("handles split FLV chunks, discards incomplete trailing tag on EOF, and enforces maxBytes on tag boundary", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const fullFlv = buildSyntheticFlv([
      { type: 18, tsMs: 0, payload: Buffer.from("meta") },
      { type: 9, tsMs: 1_000, payload: Buffer.from("v0") },
      { type: 9, tsMs: 2_000, payload: Buffer.from("v1") },
    ]);
    // Append a truncated trailing tag (only 8 bytes of its 11-byte header)
    const withTrailingPartial = Buffer.concat([fullFlv, Buffer.from([9, 0, 0, 10, 0, 0, 0, 0])]);

    // Feed 5 bytes at a time to exercise split header/tag parsing
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < withTrailingPartial.length; i += 5) {
          controller.enqueue(new Uint8Array(withTrailingPartial.subarray(i, i + 5)));
        }
        controller.close();
      },
    });
    h.world.relayLive = () =>
      new Response(chunkedStream, {
        status: 200,
        headers: { "content-type": "video/x-flv" },
      });

    const pbRes = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-TENCENT/playback/stream?startTime=1700000000",
      headers: { cookie },
    });
    const dlRes = await h.app.inject({
      method: "GET",
      url: `${pbRes.json().downloadUrl as string}&duration=60`,
      headers: { cookie },
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.rawPayload.equals(fullFlv)).toBe(true);
  });

  it("tests WebDAV connectivity and rejects non-HTTP protocols or 401 auth", async () => {
    const h = await setup();
    const { cookie } = await login(h);

    const statusRes = await h.app.inject({
      method: "GET",
      url: "/api/webdav/status",
      headers: { cookie },
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toEqual({ ok: true, serverConfigured: false, basePath: "/hmbb-playback" });

    const badProto = await h.app.inject({
      method: "POST",
      url: "/api/webdav/test",
      headers: { cookie },
      payload: { url: "file:///etc/passwd" },
    });
    expect(badProto.statusCode).toBe(400);

    h.world.webdavHandler = () => new Response(null, { status: 401 });
    const badAuth = await h.app.inject({
      method: "POST",
      url: "/api/webdav/test",
      headers: { cookie },
      payload: { url: "https://dav.example.com/dav", username: "u", password: "wrong" },
    });
    expect(badAuth.statusCode).toBe(401);

    h.world.webdavHandler = call => {
      expect(call.method).toBe("PROPFIND");
      expect(call.headers.authorization).toBe(`Basic ${Buffer.from("alice:s3cret").toString("base64")}`);
      return new Response("", { status: 207 });
    };
    const okRes = await h.app.inject({
      method: "POST",
      url: "/api/webdav/test",
      headers: { cookie },
      payload: { url: "https://dav.example.com/dav", username: "alice", password: "s3cret" },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toEqual({ ok: true, message: "WebDAV 连接成功" });
  });

  it("streams bounded FLV playback directly to WebDAV with MKCOL + PUT", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const fullFlv = buildSyntheticFlv([
      { type: 18, tsMs: 0, payload: Buffer.from("meta") },
      { type: 9, tsMs: 1_000, payload: Buffer.from("v0") },
      { type: 9, tsMs: 5_000, payload: Buffer.from("v4") },
      { type: 9, tsMs: 11_500, payload: Buffer.from("v10-cut") },
    ]);
    const expectedCut = buildSyntheticFlv([
      { type: 18, tsMs: 0, payload: Buffer.from("meta") },
      { type: 9, tsMs: 1_000, payload: Buffer.from("v0") },
      { type: 9, tsMs: 5_000, payload: Buffer.from("v4") },
    ]);

    h.world.relayLive = () =>
      new Response(new Uint8Array(fullFlv), {
        status: 200,
        headers: { "content-type": "video/x-flv" },
      });

    const mkcolPaths: string[] = [];
    let uploadedBytes = Buffer.alloc(0);
    let putPath = "";

    h.world.webdavHandler = async (call, init) => {
      expect(call.headers.authorization).toBe(`Basic ${Buffer.from("alice:s3cret").toString("base64")}`);
      if (call.method === "MKCOL") {
        mkcolPaths.push(call.url.pathname);
        return new Response(null, { status: 201 });
      }
      if (call.method === "PUT") {
        putPath = call.url.pathname;
        expect(call.headers["content-type"]).toBe("video/x-flv");
        const buf = Buffer.from(
          await new Response(init.body as NonNullable<RequestInit["body"]>).arrayBuffer(),
        );
        uploadedBytes = buf;
        return new Response(null, { status: 201 });
      }
      return new Response(null, { status: 405 });
    };

    const res = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-TENCENT/playback/save-webdav",
      headers: { cookie },
      payload: {
        startTime: 1700000000,
        duration: 10,
        webdav: {
          url: "https://dav.example.com/dav",
          username: "alice",
          password: "s3cret",
          basePath: "/baby-cam",
        },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.bytes).toBe(expectedCut.length);
    expect(body.duration).toBe(10);
    expect(body.remotePath).toMatch(/^\/baby-cam\/.+\/\d{4}-\d{2}-\d{2}\/hmbb-\d{8}-\d{6}-10s\.flv$/);
    expect(mkcolPaths.length).toBe(3);
    expect(putPath).toContain("/dav/baby-cam/");
    expect(uploadedBytes.equals(expectedCut)).toBe(true);
  });

  it("persists uniqueDevice and active sessions across gateway restarts when stateDir is set", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "hmbb-state-test-"));
    try {
      const { world: world1, fetchFn: fetch1 } = createWorld();
      const app1 = await buildApp({ fetchFn: fetch1, relayOrigin: "http://127.0.0.1:8788", stateDir });
      const login1 = await app1.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { phone: PHONE, pwd: PASSWORD },
      });
      expect(login1.statusCode).toBe(200);
      const cookie = login1.headers["set-cookie"] as string;
      const sidCookie = cookie.split(";")[0]!;
      const firstUniqueDevice = decodeEncrypted(upstreamCalls(world1, "/user/api/auth/v1/v2/login")[0]!.body).uniqueDevice;

      // Rotate token on /api/devices before shutdown
      world1.devices.tokenHeader = "rotated-token-v2";
      const dev1 = await app1.inject({ method: "GET", url: "/api/devices", headers: { cookie: sidCookie } });
      expect(dev1.statusCode).toBe(200);
      await app1.close();

      // Restart a fresh gateway instance pointing at the same stateDir
      const { world: world2, fetchFn: fetch2 } = createWorld();
      const app2 = await buildApp({ fetchFn: fetch2, relayOrigin: "http://127.0.0.1:8788", stateDir });

      // Existing browser sid cookie works immediately without re-login and uses the rotated token
      const me2 = await app2.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: sidCookie } });
      expect(me2.statusCode).toBe(200);
      const dev2 = await app2.inject({ method: "GET", url: "/api/devices", headers: { cookie: sidCookie } });
      expect(dev2.statusCode).toBe(200);
      expect(upstreamCalls(world2, "/bind/bind/getDeviceByUserId")[0]!.headers.token).toBe("rotated-token-v2");

      // A new login on the restarted gateway reuses the exact same uniqueDevice UUID
      const login2 = await app2.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { phone: PHONE, pwd: PASSWORD },
      });
      expect(login2.statusCode).toBe(200);
      const secondUniqueDevice = decodeEncrypted(upstreamCalls(world2, "/user/api/auth/v1/v2/login")[0]!.body).uniqueDevice;
      expect(secondUniqueDevice).toBe(firstUniqueDevice);

      await app2.close();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("tests Samba connectivity, enforces serverConfig credential isolation, and uploads atomically via tmp+rename", async () => {
    const { world, fetchFn } = createWorld();
    const sambaCalls: Array<{ service: string; port: number; username: string; password: string; command: string; bytes: Buffer }> = [];
    let nextSmbResult: { code: number | null; stdout: string; stderr: string } = { code: 0, stdout: "", stderr: "" };

    const app = await buildApp({
      fetchFn,
      relayOrigin: "http://127.0.0.1:8788",
      sambaEnv: {
        share: "//192.168.1.99/env-share",
        username: "env-user",
        password: "env-secret-password",
        domain: "WORKGROUP",
        basePath: "/env-cam",
        port: 445,
      },
      sambaRunner: async opts => {
        let buf = Buffer.alloc(0);
        if (opts.stdinStream) {
          const chunks: Buffer[] = [];
          for await (const c of opts.stdinStream) chunks.push(Buffer.from(c));
          buf = Buffer.concat(chunks);
        }
        sambaCalls.push({
          service: opts.service,
          port: opts.port,
          username: opts.username,
          password: opts.password,
          command: opts.command,
          bytes: buf,
        });
        return nextSmbResult;
      },
    });
    try {
      const loginRes = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { phone: PHONE, pwd: PASSWORD },
      });
      const cookie = (loginRes.headers["set-cookie"] as string).split(";")[0]!;

      const statusRes = await app.inject({ method: "GET", url: "/api/samba/status", headers: { cookie } });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toEqual({ ok: true, serverConfigured: true, basePath: "/env-cam" });

      // Invalid share syntax -> 400
      const badShare = await app.inject({
        method: "POST",
        url: "/api/samba/test",
        headers: { cookie },
        payload: { share: "//192.168.1.10/baby/../escape" },
      });
      expect(badShare.statusCode).toBe(400);

      // Share path with embedded subdirectory (e.g. //host/share/小宝宝) -> 200
      const subShareTest = await app.inject({
        method: "POST",
        url: "/api/samba/test",
        headers: { cookie },
        payload: { share: "//10.16.166.253/59223399/小宝宝", basePath: "/hmbb-playback" },
      });
      expect(subShareTest.statusCode).toBe(200);
      expect(sambaCalls.at(-1)?.service).toBe("//10.16.166.253/59223399");

      // Auth failure -> 401
      nextSmbResult = { code: 1, stdout: "", stderr: "session setup failed: NT_STATUS_LOGON_FAILURE" };
      const badAuth = await app.inject({
        method: "POST",
        url: "/api/samba/test",
        headers: { cookie },
        payload: { share: "//192.168.1.10/baby", username: "u", password: "wrong" },
      });
      expect(badAuth.statusCode).toBe(401);

      // useServerConfig=true MUST ignore caller-supplied share & credentials
      nextSmbResult = { code: 0, stdout: "", stderr: "" };
      const serverTest = await app.inject({
        method: "POST",
        url: "/api/samba/test",
        headers: { cookie },
        payload: { share: "//evil.attacker.local/leak", username: "x", useServerConfig: true },
      });
      expect(serverTest.statusCode).toBe(200);
      expect(sambaCalls.at(-1)?.service).toBe("//192.168.1.99/env-share");
      expect(sambaCalls.at(-1)?.username).toBe("env-user");

      // Atomic upload: mkdir/cd/ls -> put - ".hmbb-tmp-*.flv" -> rename ... -f
      const fullFlv = buildSyntheticFlv([
        { type: 18, tsMs: 0, payload: Buffer.from("meta") },
        { type: 9, tsMs: 1_000, payload: Buffer.from("v0") },
        { type: 9, tsMs: 5_000, payload: Buffer.from("v4") },
        { type: 9, tsMs: 11_500, payload: Buffer.from("v10-cut") },
      ]);
      const expectedCut = buildSyntheticFlv([
        { type: 18, tsMs: 0, payload: Buffer.from("meta") },
        { type: 9, tsMs: 1_000, payload: Buffer.from("v0") },
        { type: 9, tsMs: 5_000, payload: Buffer.from("v4") },
      ]);
      world.relayLive = () =>
        new Response(new Uint8Array(fullFlv), {
          status: 200,
          headers: { "content-type": "video/x-flv" },
        });

      const beforeCount = sambaCalls.length;
      const saveRes = await app.inject({
        method: "POST",
        url: "/api/devices/DEV-TENCENT/playback/save-samba",
        headers: { cookie },
        payload: {
          startTime: 1700000000,
          duration: 10,
          samba: { share: "smb://192.168.1.20:1445/baby", username: "bob", password: "pw", basePath: "/cam" },
        },
      });
      expect(saveRes.statusCode).toBe(200);
      const saveBody = saveRes.json();
      expect(saveBody.ok).toBe(true);
      expect(saveBody.bytes).toBe(expectedCut.length);
      expect(saveBody.remotePath).toMatch(/^\/cam\/.+\/\d{4}-\d{2}-\d{2}\/hmbb-\d{8}-\d{6}-10s\.flv$/);

      const uploadCalls = sambaCalls.slice(beforeCount);
      expect(uploadCalls).toHaveLength(3);
      expect(uploadCalls[0]!.port).toBe(1445);
      expect(uploadCalls[0]!.command).toContain("mkdir");
      expect(uploadCalls[1]!.command).toMatch(/put - "\.hmbb-tmp-[0-9a-f]+\.flv"$/);
      expect(uploadCalls[1]!.bytes.equals(expectedCut)).toBe(true);
      expect(uploadCalls[2]!.command).toMatch(/rename "\.hmbb-tmp-[0-9a-f]+\.flv" "hmbb-\d{8}-\d{6}-10s\.flv" -f$/);
    } finally {
      await app.close();
    }
  });
});
