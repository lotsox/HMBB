/**
 * APK wire-contract conformance and session-race tests.
 *
 * The known-answer vectors below were produced independently with `/usr/bin/openssl` (md5 +
 * AES-128-CBC + double Base64), NOT by calling `crypto.ts` to generate expected values:
 *
 *   core="${params}&reqType=${mode}&timestamp=1700000000"
 *   sign=$(printf '%s' "${core}${SALT}" | openssl dgst -md5 -r)
 *   plain="${core}&sign=${sign}"
 *   inner=$(printf '%s' "$plain" | openssl enc -aes-128-cbc -K "$KEY_HEX" -iv "$IV_HEX" -base64 -A)
 *   outer=$(printf '%s' "$inner" | base64 -w0)
 *
 * Everything else is synthetic: a programmable fake `fetch` serves both the official Simshine
 * API and the loopback relay, so tests need no credentials or network access.
 */
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { decryptPostBodyForTest, postBody } from "../src/crypto.js";
import { buildApp } from "../src/server.js";
import { Session } from "../src/session.js";
import { SessionExpiredError, UpstreamClient, UPSTREAM_ORIGIN } from "../src/upstream.js";
import type { DeviceItem, PlaybackGrant, UpstreamCredentials } from "../src/types.js";

/* ------------------------------------------------------------------ */
/* Constants / known-answer vectors                                    */
/* ------------------------------------------------------------------ */

const PHONE = "13800138000";
const PASSWORD = "s3cret-pass";
const USER_ID = "10001";
const INITIAL_TOKEN = "token-initial";
const KAT_TS = 1700000000;
const RELAY_ORIGIN = "http://127.0.0.1:8788";

/** `postBody("phone=${PHONE}&type=5", 1, 1700000000)` — OpenSSL KAT. */
const KAT_MODE1_SMS = "cFgzQTF1OUc5eXpwS0YycnBhR04ybE03M3FkMzh0emtuL3UwUkdhVUg2ekNTc3hMVEsrc3duekZ6WmV1MG5FazB2VlhQSHhkL1RUTzJnWXdGVGVCYURIR0NVY3ZQNUF4R0dlUjE1UTZFRXlTRDBZbTh1cGFiZWZDdG05aWFxUUk=";
/** `postBody("userId=10001", 2, 1700000000)` — OpenSSL KAT. */
const KAT_MODE2_USER = "OGJ0L2NnZEF0OUZyRmhGMWNGc0FoWjV2Zyt6aTN2T1BpSi9oejlVVGFCZkpSczU0cThCUDVTaThwaG5CMkJVb2o3RSsvenBGaVh4anVzRFpzNWc0M3Fkak9EajB2NGtIaU9YZEpzY29QU2hPcmFrNEpDdXRWL21Ub0h0UEV0Vmc=";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOGIN_PATH = "/user/api/auth/v1/v2/login";
const SMS_PATH = "/user/sms/sendVerify";
const DEVICE_LIST_PATH = "/bind/bind/getDeviceByUserId";
const P2P_PATH = "/bind/bind/getScP2pInfo";
const STATUS_PATH = "/bind/bind/getTencentDeviceStatus";

const DEVICE: DeviceItem = {
  deviceId: "DEV",
  deviceName: "设备",
  p2pDeviceName: "P2P",
  online: true,
  onlineStatus: "online",
  deviceType: "30",
  productId: "PROD",
  protocol: "tencent",
  canControl: true,
};

function credentials(overrides: Partial<UpstreamCredentials> = {}): UpstreamCredentials {
  return {
    token: INITIAL_TOKEN,
    userId: USER_ID,
    phone: PHONE,
    displayName: "测试用户",
    uniqueDevice: "00000000-0000-4000-8000-000000000000",
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* Fake upstream / relay                                               */
/* ------------------------------------------------------------------ */

interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string;
}

interface FakeReply {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}

type ReplyFactory = () => FakeReply | Promise<FakeReply>;

interface World {
  calls: RecordedCall[];
  login: ReplyFactory;
  sms: ReplyFactory;
  devices: ReplyFactory;
  p2p: ReplyFactory;
  status: ReplyFactory;
  relayLive: (init: RequestInit) => Promise<Response> | Response;
  relayCommand: () => Promise<Response> | Response;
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

function defaultDevices(): Record<string, unknown>[] {
  return [
    // Deliberately omits `online`, forcing the getTencentDeviceStatus fan-out.
    {
      deviceId: "DEV-STATUS",
      deviceName: "状态设备",
      p2pDeviceName: "P2P-STATUS",
      deviceType: "31",
      productId: "PROD-STATUS",
    },
    {
      deviceId: "DEV-LIVE",
      deviceName: "直播设备",
      p2pDeviceName: "P2P-LIVE",
      online: 1,
      deviceType: "30",
      productId: "PROD-LIVE",
      deviceSecrect: "SECRET-DEV-LIVE",
    },
  ];
}

function renderReply(reply: FakeReply): Response {
  return jsonResponse(reply.body, reply.status ?? 200, reply.headers);
}

function createWorld(): { world: World; fetchFn: typeof fetch } {
  const world: World = {
    calls: [],
    login: () => ({
      status: 200,
      body: { is_success: 1, data: { userId: USER_ID, nickname: "测试用户" } },
      headers: { token: INITIAL_TOKEN },
    }),
    sms: () => ({ status: 200, body: { is_success: 1, msg: "ok" } }),
    devices: () => ({ status: 200, body: { is_success: 1, data: defaultDevices() } }),
    p2p: () => ({
      status: 200,
      body: { is_success: 1, data: { _sys_xp2p_info: { value: "XP2P-TICKET" } } },
    }),
    status: () => ({ status: 200, body: { is_success: 1, data: { online: true } } }),
    relayLive: () =>
      new Response(new Uint8Array([0x46, 0x4c, 0x56, 0x01]), {
        status: 200,
        headers: { "content-type": "video/x-flv" },
      }),
    relayCommand: () => jsonResponse({ ok: true, response: "" }),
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

    if (url.origin === UPSTREAM_ORIGIN) {
      switch (url.pathname) {
        case LOGIN_PATH:
          return renderReply(await world.login());
        case SMS_PATH:
          return renderReply(await world.sms());
        case DEVICE_LIST_PATH:
          return renderReply(await world.devices());
        case P2P_PATH:
          return renderReply(await world.p2p());
        case STATUS_PATH:
          return renderReply(await world.status());
        default:
          return jsonResponse({ is_success: 0, msg: "unknown path" }, 404);
      }
    }

    if (url.origin === RELAY_ORIGIN) {
      if (url.pathname === "/live") return world.relayLive(init);
      if (url.pathname === "/command") return world.relayCommand();
    }

    return jsonResponse({ error: "unexpected fetch" }, 500);
  };

  return { world, fetchFn: fetchFn as typeof fetch };
}

/* ------------------------------------------------------------------ */
/* Harness helpers                                                     */
/* ------------------------------------------------------------------ */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length > 0) {
    const app = apps.pop();
    if (app) await app.close();
  }
});

interface Harness {
  app: FastifyInstance;
  world: World;
  clock: { value: number };
}

async function setup(): Promise<Harness> {
  const { world, fetchFn } = createWorld();
  const clock = { value: KAT_TS * 1_000 };
  const app = await buildApp({
    fetchFn,
    relayOrigin: RELAY_ORIGIN,
    nowFn: () => clock.value,
    upstreamOrigin: UPSTREAM_ORIGIN,
  });
  apps.push(app);
  return { app, world, clock };
}

function sidFrom(response: { headers: Record<string, unknown> }): string {
  const header = response.headers["set-cookie"];
  const raw = Array.isArray(header) ? header[0] : header;
  expect(typeof raw).toBe("string");
  const match = /\bsid=([^;]*)/.exec(String(raw));
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
}

async function login(
  h: Harness,
  options: { phone?: string; pwd?: string; code?: string } = {},
): Promise<{ sid: string; cookie: string }> {
  const payload: Record<string, string> = {
    phone: options.phone ?? PHONE,
    pwd: options.pwd ?? PASSWORD,
  };
  if (options.code !== undefined) payload.code = options.code;

  const response = await h.app.inject({ method: "POST", url: "/api/auth/login", payload });
  expect(response.statusCode).toBe(200);
  const sid = sidFrom(response);
  expect(sid.length).toBeGreaterThan(10);
  return { sid, cookie: `sid=${sid}` };
}

async function loadDevices(h: Harness, cookie: string): Promise<void> {
  const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
  expect(response.statusCode).toBe(200);
}

async function unlockLive(h: Harness, cookie: string, deviceId = "DEV-LIVE"): Promise<void> {
  const response = await h.app.inject({
    method: "GET",
    url: `/api/devices/${encodeURIComponent(deviceId)}/live?quality=high`,
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
}

function upstreamCalls(world: World, pathname: string): RecordedCall[] {
  return world.calls.filter(call => call.url.origin === UPSTREAM_ORIGIN && call.url.pathname === pathname);
}

function singleCall(world: World, pathname: string): RecordedCall {
  const calls = upstreamCalls(world, pathname);
  expect(calls).toHaveLength(1);
  return calls[0] as RecordedCall;
}

const META_KEYS: ReadonlySet<string> = new Set(["reqType", "timestamp", "sign"]);

function businessKeys(params: URLSearchParams): string[] {
  return [...params.keys()].filter(key => !META_KEYS.has(key)).sort();
}

interface WireExpectation {
  pathname: string;
  reqType: 1 | 2;
  token: string;
  secret: string;
  keys: readonly string[];
}

/** Asserts every mandatory header, the single `data` field and the signed meta fields. */
function assertWire(call: RecordedCall, expected: WireExpectation): URLSearchParams {
  expect(call.method).toBe("POST");
  expect(call.url.origin).toBe(UPSTREAM_ORIGIN);
  expect(call.url.pathname).toBe(expected.pathname);
  expect(call.url.search).toBe("");

  expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  expect(call.headers.accept).toBe("application/json");
  // Headers the APK sends unconditionally, including on pre-login endpoints.
  expect(call.headers.lang).toBe("cn");
  expect(call.headers.apptype).toBe("1");
  expect(call.headers.ua).toBe("0");
  expect(call.headers.version).toBe("3.4.2");
  // Empty before login, populated from the server-side session afterwards.
  expect(call.headers.token).toBe(expected.token);
  expect(call.headers.secret).toBe(expected.secret);

  const form = new URLSearchParams(call.body);
  expect([...form.keys()]).toEqual(["data"]);
  const data = form.get("data");
  expect(typeof data).toBe("string");
  expect(call.body).toBe(new URLSearchParams({ data: String(data) }).toString());

  const params = new URLSearchParams(decryptPostBodyForTest(String(data)));
  expect(params.get("reqType")).toBe(String(expected.reqType));
  expect(params.get("timestamp")).toBe(String(KAT_TS));
  expect(params.get("sign")).toMatch(/^[0-9a-f]{32}$/);
  expect(businessKeys(params)).toEqual([...expected.keys].sort());
  return params;
}

/* ================================================================== */
/* 1. Independent OpenSSL known-answer vectors                        */
/* ================================================================== */

describe("OpenSSL known-answer vectors", () => {
  it("matches the mode-1 vector for phone + type=5", () => {
    expect(postBody(`phone=${PHONE}&type=5`, 1, KAT_TS)).toBe(KAT_MODE1_SMS);
  });

  it("matches the mode-2 vector for userId=10001", () => {
    expect(postBody("userId=10001", 2, KAT_TS)).toBe(KAT_MODE2_USER);
  });

  it("puts each vector into exactly one URL-encoded data field on the wire", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      calls.push({
        url,
        method: (init.method ?? "GET").toUpperCase(),
        headers: headersToObject(init.headers),
        body: typeof init.body === "string" ? init.body : "",
      });
      return jsonResponse({ is_success: 1 });
    };

    const client = new UpstreamClient({
      fetchFn: fetchFn as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });
    // Drive the real request builder with the exact parameters the vectors cover.
    const probe = client as unknown as {
      call(
        path: string,
        params: Record<string, string>,
        mode: 1 | 2,
      ): Promise<{ response: Response; body: Record<string, unknown> }>;
    };

    await probe.call("probe/sms", { phone: PHONE, type: "5" }, 1);
    await probe.call("probe/user", { userId: "10001" }, 2);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.body).toBe(new URLSearchParams({ data: KAT_MODE1_SMS }).toString());
    expect(calls[1]?.body).toBe(new URLSearchParams({ data: KAT_MODE2_USER }).toString());

    for (const call of calls) {
      const form = new URLSearchParams(call.body);
      expect([...form.keys()]).toEqual(["data"]);
      expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    }
  });
});

/* ================================================================== */
/* 2. All APK endpoint wire shapes                                    */
/* ================================================================== */

describe("APK endpoint wire matrix", () => {
  it("login without code: POST, mode 1, no code key, empty token/secret", async () => {
    const h = await setup();
    await login(h);

    const params = assertWire(singleCall(h.world, LOGIN_PATH), {
      pathname: LOGIN_PATH,
      reqType: 1,
      token: "",
      secret: "",
      keys: ["channel", "model", "phone", "phoneType", "pwd", "uniqueDevice"],
    });

    expect(params.has("code")).toBe(false);
    expect(params.get("phone")).toBe(PHONE);
    expect(params.get("pwd")).toBe(PASSWORD);
    expect(params.get("phoneType")).toBe("0");
    expect(params.get("channel")).toBe("oss");
    expect(params.get("model")).toBe("Android,WebGateway/1.0,14,3.4.2(193)");
    expect(params.get("uniqueDevice")).toMatch(UUID_RE);
  });

  it("login with code: POST, mode 1, forwards the SMS code", async () => {
    const h = await setup();
    await login(h, { code: "654321" });

    const params = assertWire(singleCall(h.world, LOGIN_PATH), {
      pathname: LOGIN_PATH,
      reqType: 1,
      token: "",
      secret: "",
      keys: ["channel", "code", "model", "phone", "phoneType", "pwd", "uniqueDevice"],
    });

    expect(params.get("code")).toBe("654321");
    expect(params.get("phone")).toBe(PHONE);
    expect(params.get("pwd")).toBe(PASSWORD);
  });

  it("sendSmsVerify: POST, mode 1, exact captcha fields and type=5", async () => {
    const h = await setup();
    const response = await h.app.inject({
      method: "POST",
      url: "/api/auth/send-sms",
      payload: {
        phone: PHONE,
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

    const params = assertWire(singleCall(h.world, SMS_PATH), {
      pathname: SMS_PATH,
      reqType: 1,
      token: "",
      secret: "",
      keys: ["captchaId", "captchaOutput", "genTime", "lotNumber", "passToken", "phone", "type"],
    });

    expect(params.get("phone")).toBe(PHONE);
    expect(params.get("type")).toBe("5");
    expect(params.get("captchaId")).toBe("128cd93a6b8d582e3d066acbad4cf6e5");
    expect(params.get("lotNumber")).toBe("lot-123");
    expect(params.get("captchaOutput")).toBe("out-456");
    expect(params.get("passToken")).toBe("pass-789");
    expect(params.get("genTime")).toBe("1700000000");
  });

  it("getDeviceByUserId: POST, mode 2, only userId, populated token/secret", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const params = assertWire(singleCall(h.world, DEVICE_LIST_PATH), {
      pathname: DEVICE_LIST_PATH,
      reqType: 2,
      token: INITIAL_TOKEN,
      secret: USER_ID,
      keys: ["userId"],
    });

    expect(params.get("userId")).toBe(USER_ID);
  });

  it("getScP2pInfo: POST, mode 2, deviceName/productId/secret", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);
    await unlockLive(h, cookie);

    const params = assertWire(singleCall(h.world, P2P_PATH), {
      pathname: P2P_PATH,
      reqType: 2,
      token: INITIAL_TOKEN,
      secret: USER_ID,
      keys: ["deviceName", "productId", "secret"],
    });

    expect(params.get("deviceName")).toBe("P2P-LIVE");
    expect(params.get("productId")).toBe("PROD-LIVE");
    expect(params.get("secret")).toBe(USER_ID);
  });

  it("getTencentDeviceStatus: POST, mode 2, deviceName/productId only", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    const params = assertWire(singleCall(h.world, STATUS_PATH), {
      pathname: STATUS_PATH,
      reqType: 2,
      token: INITIAL_TOKEN,
      secret: USER_ID,
      keys: ["deviceName", "productId"],
    });

    expect(params.get("deviceName")).toBe("P2P-STATUS");
    expect(params.get("productId")).toBe("PROD-STATUS");
    expect(params.has("secret")).toBe(false);
  });
});

describe("buildApp upstreamOrigin injection", () => {
  it("targets the injected official API origin", async () => {
    const origin = "https://upstream.example.test";
    const calls: RecordedCall[] = [];
    const fetchFn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      calls.push({
        url,
        method: (init.method ?? "GET").toUpperCase(),
        headers: headersToObject(init.headers),
        body: typeof init.body === "string" ? init.body : "",
      });
      return jsonResponse(
        { is_success: 1, data: { userId: USER_ID, nickname: "测试用户" } },
        200,
        { token: INITIAL_TOKEN },
      );
    };

    const app = await buildApp({
      fetchFn: fetchFn as typeof fetch,
      relayOrigin: RELAY_ORIGIN,
      nowFn: () => KAT_TS * 1_000,
      upstreamOrigin: origin,
    });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { phone: PHONE, pwd: PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.origin).toBe(origin);
    expect(calls[0]?.url.pathname).toBe(LOGIN_PATH);
  });
});

/* ================================================================== */
/* 3. 500713 session expiry                                           */
/* ================================================================== */

const EXPIRY_CODES: ReadonlyArray<{ label: string; code: number | string }> = [
  { label: "numeric 500713", code: 500713 },
  { label: 'string "500713"', code: "500713" },
];

async function expectReplayRejected(h: Harness, cookie: string): Promise<void> {
  const replay = await h.app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
  expect(replay.statusCode).toBe(401);
  expect(replay.json()).toEqual({ ok: false, reason: "unauthorized" });
}

describe.each(EXPIRY_CODES)("$label", ({ code }) => {
  it("is detected on getDeviceByUserId and destroys the server-side session", async () => {
    const h = await setup();
    const { cookie } = await login(h);

    h.world.devices = () => ({ status: 200, body: { is_success: code } });

    const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      ok: false,
      reason: "session_expired",
      message: "登录已过期，请重新登录",
    });
    expect(String(response.headers["set-cookie"])).toContain("sid=");

    // Replaying the original cookie proves destruction happened server-side, independent of
    // the browser honouring `clearCookie`.
    await expectReplayRejected(h, cookie);
  });

  it("is detected on getScP2pInfo and destroys the server-side session", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    h.world.p2p = () => ({ status: 200, body: { is_success: 0, code } });

    const response = await h.app.inject({
      method: "GET",
      url: "/api/devices/DEV-LIVE/live?quality=high",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ ok: false, reason: "session_expired" });
    await expectReplayRejected(h, cookie);
  });

  it("is not swallowed by the getTencentDeviceStatus fan-out after a successful list", async () => {
    const h = await setup();
    const { cookie } = await login(h);

    h.world.devices = () => ({
      status: 200,
      body: {
        is_success: 1,
        data: [
          {
            deviceId: "DEV-NO-ONLINE",
            deviceName: "无在线标记",
            p2pDeviceName: "P2P-NO-ONLINE",
            deviceType: "31",
            productId: "PROD-NO-ONLINE",
          },
        ],
      },
    });
    h.world.status = () => ({ status: 200, body: { is_success: 0, data: { code } } });

    const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ ok: false, reason: "session_expired" });

    // The list itself succeeded and the fan-out call happened; only the expiry surfaced.
    expect(upstreamCalls(h.world, DEVICE_LIST_PATH)).toHaveLength(1);
    expect(upstreamCalls(h.world, STATUS_PATH)).toHaveLength(1);
    await expectReplayRejected(h, cookie);
  });
});

describe("500713 edge cases", () => {
  it("is detected on a parseable non-2xx response instead of becoming a 502", async () => {
    const h = await setup();
    const { cookie } = await login(h);

    h.world.devices = () => ({ status: 502, body: { is_success: 0, code: "500713" } });

    const response = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ ok: false, reason: "session_expired" });
    await expectReplayRejected(h, cookie);
  });

  it("is wired on /api/devices/:id/command when a fresh ticket is required", async () => {
    const h = await setup();
    const { cookie } = await login(h);
    await loadDevices(h, cookie);

    h.world.p2p = () => ({ status: 200, body: { is_success: 500713 } });

    const response = await h.app.inject({
      method: "POST",
      url: "/api/devices/DEV-LIVE/command",
      headers: { cookie },
      payload: { type: "led", enabled: true },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ ok: false, reason: "session_expired" });
    await expectReplayRejected(h, cookie);
  });

  it("does not rotate the token carried by a 500713 response", async () => {
    const session = new Session(credentials(), { nowFn: () => KAT_TS * 1_000 });
    const fetchFn = async (): Promise<Response> =>
      jsonResponse({ is_success: 500713 }, 200, { token: "must-not-apply" });
    const client = new UpstreamClient({
      fetchFn: fetchFn as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });

    await expect(client.getDevices(session)).rejects.toBeInstanceOf(SessionExpiredError);
    expect(session.token).toBe(INITIAL_TOKEN);
    expect(session.tokenVersion).toBe(0);
  });

  it("carries the session sid and sent token version on the error", async () => {
    const session = new Session(credentials(), { nowFn: () => KAT_TS * 1_000 });
    const fetchFn = async (): Promise<Response> => jsonResponse({ is_success: 500713 });
    const client = new UpstreamClient({
      fetchFn: fetchFn as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });

    await expect(client.getDevices(session)).rejects.toMatchObject({
      sessionSid: session.sid,
      sentTokenVersion: 0,
    });
  });

  it("does not destroy a session that rotated while a stale 500713 was in flight", async () => {
    const h = await setup();
    const { cookie } = await login(h);

    const firstStarted = deferred<void>();
    const firstReply = deferred<FakeReply>();
    let deviceCalls = 0;
    h.world.devices = () => {
      deviceCalls += 1;
      if (deviceCalls === 1) {
        firstStarted.resolve();
        return firstReply.promise;
      }
      return { status: 200, body: { is_success: 1, data: [] }, headers: { token: "token-rotated" } };
    };

    const stale = h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    await firstStarted.promise;

    // This response wins the rotation race and bumps tokenVersion to 1.
    const fresh = await h.app.inject({ method: "GET", url: "/api/devices", headers: { cookie } });
    expect(fresh.statusCode).toBe(200);

    // The earlier-started request now reports expiry against the superseded token.
    firstReply.resolve({ status: 200, body: { is_success: 500713 } });
    const staleResponse = await stale;

    // A stale expiry must ask the browser to retry with a 409, never a 401 (which logs it out).
    expect(staleResponse.statusCode).toBe(409);
    expect(staleResponse.json()).toEqual({
      ok: false,
      reason: "retry_required",
      message: "登录凭证已更新，请重试",
    });
    // Stale expiry must not clear the cookie or destroy the rotated session.
    expect(staleResponse.headers["set-cookie"]).toBeUndefined();
    const me = await h.app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
  });
});

/* ================================================================== */
/* 4. Session lifecycle / token races                                 */
/* ================================================================== */

describe("Session lifecycle guards", () => {
  it("updateToken rejects blank, stale-version and post-destroy writes", () => {
    const session = new Session(credentials());

    expect(session.tokenVersion).toBe(0);
    expect(session.updateToken(undefined)).toBe(false);
    expect(session.updateToken(null)).toBe(false);
    expect(session.updateToken("   ")).toBe(false);

    expect(session.updateToken("token-v1", 0)).toBe(true);
    expect(session.token).toBe("token-v1");
    expect(session.tokenVersion).toBe(1);

    // Same-token responses (e.g. two concurrent calls carrying the same header) are NOT
    // rotations: they must not bump the version and turn a genuine rotation stale.
    expect(session.updateToken("token-v1", 1)).toBe(false);
    expect(session.updateToken("  token-v1  ", 1)).toBe(false);
    expect(session.token).toBe("token-v1");
    expect(session.tokenVersion).toBe(1);

    // Earlier-started response arriving late must not overwrite the newer token.
    expect(session.updateToken("token-stale", 0)).toBe(false);
    expect(session.token).toBe("token-v1");
    expect(session.tokenVersion).toBe(1);

    expect(session.updateToken("token-v2", 1)).toBe(true);
    expect(session.tokenVersion).toBe(2);

    session.destroy();
    expect(session.updateToken("token-after-destroy", 2)).toBe(false);
    expect(session.token).toBe("token-v2");
    expect(session.tokenVersion).toBe(2);
  });

  it("destroy aborts registered streams and blocks late registration/grants", () => {
    const session = new Session(credentials(), { nowFn: () => 0 });
    const stream = new AbortController();
    const cleanup = session.registerStream(stream);
    expect(session.activeStreams.size).toBe(1);
    expect(stream.signal.aborted).toBe(false);

    session.destroy();
    expect(session.isDestroyed).toBe(true);
    expect(stream.signal.aborted).toBe(true);
    expect(session.activeStreams.size).toBe(0);
    cleanup();

    // A request resuming after `await` can no longer register an orphaned stream.
    const lateStream = new AbortController();
    const lateCleanup = session.registerStream(lateStream);
    expect(lateStream.signal.aborted).toBe(true);
    expect(session.activeStreams.size).toBe(0);
    lateCleanup();

    const grant: PlaybackGrant = {
      deviceId: "DEV",
      xp2pInfo: "ticket",
      productId: "PROD",
      p2pDeviceName: "P2P",
      quality: "high",
      expiresAt: 60_000,
    };
    session.setGrant(grant);
    expect(session.getValidGrant("DEV")).toBeUndefined();

    session.cacheDevices([DEVICE]);
    expect(session.listDevices()).toEqual([]);
  });

  it("tracks whether the device whitelist has ever been loaded", () => {
    const session = new Session(credentials());
    expect(session.hasLoadedDevices).toBe(false);
    session.cacheDevices([DEVICE]);
    expect(session.hasLoadedDevices).toBe(true);

    const alias = new Session(credentials());
    expect(alias.hasLoadedDevices).toBe(false);
    alias.setDevices([DEVICE]);
    expect(alias.hasLoadedDevices).toBe(true);
  });

  it("isolates concurrent grants by grantId, device and expiry", () => {
    const clock = { value: 1_000 };
    const session = new Session(credentials(), { nowFn: () => clock.value });
    const grant = (xp2pInfo: string, expiresAt: number): PlaybackGrant => ({
      deviceId: "DEV",
      xp2pInfo,
      productId: "PROD",
      p2pDeviceName: "P2P",
      quality: "high",
      expiresAt,
    });

    const firstId = session.setGrant(grant("ticket-1", 61_000));
    const secondId = session.setGrant(grant("ticket-2", 62_000));
    expect(firstId).toMatch(/^[0-9a-f]{32}$/);
    expect(secondId).toMatch(/^[0-9a-f]{32}$/);
    expect(firstId).not.toBe(secondId);

    // Both tabs keep their own grant; the fallback points at the most recent one.
    expect(session.getGrantById(firstId, "DEV")?.xp2pInfo).toBe("ticket-1");
    expect(session.getGrantById(secondId, "DEV")?.xp2pInfo).toBe("ticket-2");
    expect(session.getValidGrant("DEV")?.xp2pInfo).toBe("ticket-2");
    expect(session.getGrantById(firstId, "OTHER-DEVICE")).toBeUndefined();

    clock.value = 61_000;
    expect(session.getGrantById(firstId, "DEV")).toBeUndefined();
    expect(session.getGrantById(secondId, "DEV")?.xp2pInfo).toBe("ticket-2");

    clock.value = 62_000;
    expect(session.getGrantById(secondId, "DEV")).toBeUndefined();
    expect(session.getValidGrant("DEV")).toBeUndefined();
  });

  it("ignores a late in-flight token response after destroy", async () => {
    const session = new Session(credentials(), { nowFn: () => KAT_TS * 1_000 });
    const started = deferred<void>();
    const release = deferred<void>();
    const fetchFn = async (): Promise<Response> => {
      started.resolve();
      await release.promise;
      return jsonResponse({ is_success: 1, data: [] }, 200, { token: "late-token" });
    };
    const client = new UpstreamClient({
      fetchFn: fetchFn as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });

    const pending = client.getDevices(session);
    await started.promise;
    session.destroy();
    const versionAfterDestroy = session.tokenVersion;

    release.resolve();
    await expect(pending).resolves.toEqual([]);

    expect(session.token).toBe(INITIAL_TOKEN);
    expect(session.tokenVersion).toBe(versionAfterDestroy);
    expect(session.updateToken("late", versionAfterDestroy)).toBe(false);
  });

  it("does not overwrite a newer token with an earlier-started concurrent response", async () => {
    const session = new Session(credentials(), { nowFn: () => KAT_TS * 1_000 });
    const firstStarted = deferred<void>();
    const firstResponse = deferred<Response>();
    let calls = 0;

    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      if (calls === 1) {
        firstStarted.resolve();
        return firstResponse.promise;
      }
      return jsonResponse({ is_success: 1, data: [] }, 200, { token: "token-new" });
    };
    const client = new UpstreamClient({
      fetchFn: fetchFn as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });

    const earlier = client.getDevices(session);
    await firstStarted.promise;

    const later = client.getDevices(session);
    await expect(later).resolves.toEqual([]);
    expect(session.token).toBe("token-new");
    expect(session.tokenVersion).toBe(1);

    // The earlier request now answers with its older token and must lose the race.
    firstResponse.resolve(jsonResponse({ is_success: 1, data: [] }, 200, { token: "token-old" }));
    await expect(earlier).resolves.toEqual([]);

    expect(session.token).toBe("token-new");
    expect(session.tokenVersion).toBe(1);
  });

  it("parses real APK stringified TencentDeviceData (`Online: 1|0`) and double-encoded P2PData (`Data._sys_xp2p_info.Value`)", async () => {
    const session = new Session({
      token: "tok-live",
      userId: "88001",
      phone: "13800138000",
      displayName: "测试用户",
      uniqueDevice: "uuid-1",
    });

    const fetchFn = async (input: string | URL): Promise<Response> => {
      const pathname = new URL(typeof input === "string" ? input : input.toString()).pathname;
      if (pathname === "/bind/bind/getDeviceByUserId") {
        // Real DataBean has NO `online` field.
        return jsonResponse({
          is_success: 1,
          data: [
            {
              deviceId: "DEV-ONLINE",
              deviceName: "婴儿房",
              p2pDeviceName: "P2P_ONLINE",
              productId: "PROD_B4",
              deviceType: 37,
            },
            {
              deviceId: "DEV-OFFLINE",
              deviceName: "客厅",
              p2pDeviceName: "P2P_OFFLINE",
              productId: "PROD_B4",
              deviceType: 37,
            },
          ],
        });
      }
      if (pathname === "/bind/bind/getTencentDeviceStatus") {
        // Return Online=1 for first call, Online=0 for second call using real stringified JSON.
        return jsonResponse({
          is_success: 1,
          data: JSON.stringify({
            DeviceName: "P2P_ONLINE",
            DevicePsk: "secret-psk",
            EnableState: 1,
            ExpireTime: 0,
            LoginTime: 1700000000,
            Online: 1,
            RequestId: "req-status-1",
          }),
        });
      }
      if (pathname === "/bind/bind/getScP2pInfo") {
        // Real P2PInfoData wraps Tencent DescribeDeviceData as a string containing stringified `Data`.
        const innerData = JSON.stringify({
          _sys_xp2p_info: {
            LastUpdate: 1700000000,
            Value: "XP2P_REAL_PROD_TICKET_V1",
          },
        });
        return jsonResponse({
          is_success: 1,
          data: JSON.stringify({
            Data: innerData,
            RequestId: "req-p2p-1",
          }),
        });
      }
      throw new Error(`Unexpected path: ${pathname}`);
    };

    const client = new UpstreamClient({
      fetchFn: fetchFn as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });

    const devices = await client.getDevices(session);
    expect(devices).toHaveLength(2);
    expect(devices[0]!.online).toBe(true);

    const ticket = await client.getP2pInfo(session, devices[0]!);
    expect(ticket).toBe("XP2P_REAL_PROD_TICKET_V1");
  });

  it("preserves the upstream business message when getP2pInfo fails", async () => {
    const session = new Session(credentials());
    const fetchFn = async (): Promise<Response> =>
      jsonResponse({ is_success: 0, msg: "设备当前不在线" });
    const client = new UpstreamClient({
      fetchFn: fetchFn as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });

    await expect(client.getP2pInfo(session, DEVICE)).rejects.toThrow("设备当前不在线");
  });

  it("reads data.userName first and rejects credentials missing token/userId", async () => {
    const fetchFn = async (): Promise<Response> =>
      jsonResponse(
        { is_success: 1, data: { userId: USER_ID, userName: "登录用户名", nickname: "昵称" } },
        200,
        { token: "login-token" },
      );
    const client = new UpstreamClient({
      fetchFn: fetchFn as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });

    const ok = await client.login(PHONE, PASSWORD);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.credentials.displayName).toBe("登录用户名");
      expect(ok.credentials.token).toBe("login-token");
      expect(ok.credentials.userId).toBe(USER_ID);
    }

    const noTokenClient = new UpstreamClient({
      fetchFn: (async (): Promise<Response> =>
        jsonResponse({
          is_success: 1,
          data: { userId: USER_ID, userName: "无令牌" },
        })) as typeof fetch,
      nowFn: () => KAT_TS * 1_000,
      baseUrl: UPSTREAM_ORIGIN,
    });
    await expect(noTokenClient.login(PHONE, PASSWORD)).resolves.toMatchObject({
      ok: false,
      reason: "invalid_credentials",
    });
  });
});
