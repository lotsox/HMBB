/**
 * Real-TCP end-to-end coverage for the browser -> gateway -> upstream -> relay journey.
 *
 * This suite deliberately avoids `app.inject()` and fake `fetch` implementations:
 *
 *   1. a real `node:http` mock of the Simshine upstream API,
 *   2. a real `node:http` mock of the loopback XP2P relay, and
 *   3. a real Fastify gateway listening on `127.0.0.1:0`.
 *
 * The browser is simulated with the global Node `fetch`, a small per-test Cookie jar, and real
 * response-body reads. That exercises the actual TCP stack, real `Set-Cookie`/`Cookie` handling,
 * real chunked FLV streaming and the real static SPA serving of `web/dist`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { buildXp2pCmdPayload } from "../src/commands.js";
import { decryptPostBodyForTest } from "../src/crypto.js";
import { buildApp } from "../src/server.js";

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const PHONE = "13800138000";
const PASSWORD = "e2e-password";
const USER_ID = "88001";
const DISPLAY_NAME = "宝宝妈";
const SMS_CODE = "654321";
const CAPTCHA_ID = "128cd93a6b8d582e3d066acbad4cf6e5";
const CAPTCHA_LOT = "lot-really-real";
const CAPTCHA_OUTPUT = "captcha-output-really-real";
const CAPTCHA_PASS_TOKEN = "pass-token-really-real";
const CAPTCHA_GEN_TIME = "1700000000";

const LOGIN_PATH = "/user/api/auth/v1/v2/login";
const SMS_PATH = "/user/sms/sendVerify";
const DEVICE_LIST_PATH = "/bind/bind/getDeviceByUserId";
const P2P_INFO_PATH = "/bind/bind/getScP2pInfo";

const INITIAL_TOKEN = "tok-v1";
const ROTATED_TOKEN = "tok-v2";
const XP2P_TICKET = "XP2P_TICKET_REAL_E2E";
const DEVICE_SECRET = "TOP_SECRET_MUST_STRIP";

const DEVICE_BABY4 = "DEV-BABY4";
const DEVICE_TUTK = "DEV-TUTK";
const PRODUCT_BABY4 = "PROD-BABY4";
const P2P_NAME_BABY4 = "P2P-BABY4";

const FLV_HEADER = Buffer.from("FLV\x01\x05\x00\x00\x00\x09");
const CLOCK_START = 1_700_000_000_000;

type HeaderMap = Record<string, string>;
type JsonObject = Record<string, unknown>;

interface RecordedCall {
  method: string;
  path: string;
  headers: HeaderMap;
  params: Record<string, string>;
}

interface UpstreamState {
  requireSms: boolean;
  rotateTokenOnDevices: boolean;
  forceExpired500713: boolean;
  currentToken: string;
}

interface UpstreamMock {
  origin: string;
  state: UpstreamState;
  calls: RecordedCall[];
  violations: string[];
  close: () => Promise<void>;
}

interface RelayStreamRecord {
  headers: HeaderMap;
  query: Record<string, string>;
  closed: Promise<{ early: boolean }>;
}

interface RelayCommandRecord {
  headers: HeaderMap;
  body: string;
  json: JsonObject;
}

interface RelayMock {
  origin: string;
  streams: RelayStreamRecord[];
  commandCalls: RelayCommandRecord[];
  destroyStreams: () => void;
  close: () => Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function headerValue(headers: IncomingMessage["headers"], name: string): string {
  const value = headers[name];
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

function headerMap(headers: IncomingMessage["headers"]): HeaderMap {
  const result: HeaderMap = {};
  for (const [name, value] of Object.entries(headers)) {
    result[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
  }
  return result;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: HeaderMap = {},
): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...headers,
  });
  response.end(text);
}

function listen(server: Server): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("mock server did not expose a TCP port"));
        return;
      }
      resolve(`http://127.0.0.1:${(address as AddressInfo).port}`);
    });
  });
}

async function closeServer(server: Server, destroySockets: () => void): Promise<void> {
  destroySockets();
  server.closeAllConnections();
  await new Promise<void>(resolve => {
    if (!server.listening) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 1_000);
    timer.unref();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${String(ms)}ms waiting for ${label}`)),
      ms,
    );
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/* ------------------------------------------------------------------ */
/* Mock upstream                                                       */
/* ------------------------------------------------------------------ */

function rawDevices(): JsonObject[] {
  return [
    {
      deviceId: DEVICE_BABY4,
      deviceName: "宝宝房",
      p2pDeviceName: P2P_NAME_BABY4,
      online: 1,
      deviceType: "30",
      productId: PRODUCT_BABY4,
      // Raw upstream JSON really carries this; the gateway whitelist must strip it.
      deviceSecrect: DEVICE_SECRET,
      token: "RAW_DEVICE_TOKEN_MUST_STRIP",
      xp2pInfo: "RAW_XP2P_MUST_STRIP",
      extra: { nested: "RAW_EXTRA_MUST_STRIP" },
    },
    {
      deviceId: DEVICE_TUTK,
      deviceName: "客厅",
      p2pDeviceName: "",
      online: 0,
      deviceType: "3",
      productId: "",
      tutkId: "TUTK_REAL_E2E_UID",
      deviceSecrect: "TUTK_SECRET_MUST_STRIP",
    },
  ];
}

async function createUpstreamMock(): Promise<UpstreamMock> {
  const state: UpstreamState = {
    requireSms: true,
    rotateTokenOnDevices: true,
    forceExpired500713: false,
    currentToken: INITIAL_TOKEN,
  };
  const calls: RecordedCall[] = [];
  const violations: string[] = [];

  function violation(message: string): void {
    violations.push(message);
  }

  function validateCommonHeaders(request: IncomingMessage, path: string): boolean {
    let ok = true;
    const expected: ReadonlyArray<[string, string]> = [
      ["lang", "cn"],
      ["apptype", "1"],
      ["ua", "0"],
      ["version", "3.4.2"],
    ];
    for (const [name, value] of expected) {
      const actual = headerValue(request.headers, name);
      if (actual !== value) {
        violation(`${path}: header ${name}=${JSON.stringify(actual)} expected ${JSON.stringify(value)}`);
        ok = false;
      }
    }
    if (!Object.prototype.hasOwnProperty.call(request.headers, "token")) {
      violation(`${path}: missing token header`);
      ok = false;
    }
    if (!Object.prototype.hasOwnProperty.call(request.headers, "secret")) {
      violation(`${path}: missing secret header`);
      ok = false;
    }
    return ok;
  }

  function expectHeader(
    request: IncomingMessage,
    name: string,
    expected: string,
    path: string,
  ): boolean {
    const actual = headerValue(request.headers, name);
    if (actual !== expected) {
      violation(`${path}: header ${name}=${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);
      return false;
    }
    return true;
  }

  function parseForm(
    request: IncomingMessage,
    body: string,
    path: string,
  ): URLSearchParams | null {
    const form = new URLSearchParams(body);
    const encrypted = form.get("data");
    if (!encrypted) {
      violation(`${path}: missing data field`);
      return null;
    }

    let plain: string;
    try {
      plain = decryptPostBodyForTest(encrypted);
    } catch (error) {
      violation(`${path}: data field is not a valid encrypted post body (${String(error)})`);
      return null;
    }

    const params = new URLSearchParams(plain);
    calls.push({
      method: request.method ?? "GET",
      path,
      headers: headerMap(request.headers),
      params: Object.fromEntries(params.entries()),
    });
    return params;
  }

  function expectReqType(params: URLSearchParams, expected: string, path: string): boolean {
    const actual = params.get("reqType");
    if (actual !== expected) {
      violation(`${path}: reqType=${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);
      return false;
    }
    return true;
  }

  async function handleUpstream(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    if (request.method !== "POST") {
      violation(`${path}: expected POST, received ${request.method ?? "unknown"}`);
      writeJson(response, 405, { is_success: 0, msg: "method not allowed" });
      return;
    }

    const body = await readBody(request);

    switch (path) {
      case LOGIN_PATH: {
        const headersOk =
          validateCommonHeaders(request, path) &&
          expectHeader(request, "token", "", path) &&
          expectHeader(request, "secret", "", path);
        const parsed = parseForm(request, body, path);
        if (!headersOk || !parsed) {
          writeJson(response, 400, { is_success: 0, msg: "bad upstream login request" });
          return;
        }
        const params = parsed;
        if (!expectReqType(params, "1", path)) {
          writeJson(response, 400, { is_success: 0, msg: "bad reqType" });
          return;
        }
        if (params.get("phone") !== PHONE) {
          violation(`${path}: phone=${JSON.stringify(params.get("phone"))} expected ${JSON.stringify(PHONE)}`);
        }
        if (params.get("pwd") !== PASSWORD) {
          violation(`${path}: unexpected password`);
        }

        if (!params.get("code")) {
          if (state.requireSms) {
            writeJson(response, 200, { is_success: 500616, msg: "新设备需要短信验证" });
          } else {
            writeJson(response, 200, { is_success: 0, msg: "missing code" });
          }
          return;
        }
        if (params.get("code") === SMS_CODE) {
          writeJson(
            response,
            200,
            { is_success: 1, data: { userId: USER_ID, nickname: DISPLAY_NAME } },
            { token: INITIAL_TOKEN },
          );
          return;
        }
        writeJson(response, 200, { is_success: 0, msg: "invalid sms code" });
        return;
      }

      case SMS_PATH: {
        const headersOk =
          validateCommonHeaders(request, path) &&
          expectHeader(request, "token", "", path) &&
          expectHeader(request, "secret", "", path);
        const parsed = parseForm(request, body, path);
        if (!headersOk || !parsed) {
          writeJson(response, 400, { is_success: 0, msg: "bad upstream sms request" });
          return;
        }
        const params = parsed;
        const valid =
          expectReqType(params, "1", path) &&
          params.get("type") === "5" &&
          params.get("phone") === PHONE &&
          params.get("captchaId") === CAPTCHA_ID &&
          params.get("lotNumber") === CAPTCHA_LOT &&
          params.get("captchaOutput") === CAPTCHA_OUTPUT &&
          params.get("passToken") === CAPTCHA_PASS_TOKEN &&
          params.get("genTime") === CAPTCHA_GEN_TIME;
        if (!valid) {
          violation(`${path}: captcha payload did not match the expected exact fields`);
          writeJson(response, 400, { is_success: 0, msg: "bad captcha payload" });
          return;
        }
        writeJson(response, 200, { is_success: 1 });
        return;
      }

      case DEVICE_LIST_PATH: {
        const headersOk =
          validateCommonHeaders(request, path) &&
          expectHeader(request, "token", state.currentToken, path) &&
          expectHeader(request, "secret", USER_ID, path);
        const parsed = parseForm(request, body, path);
        if (!headersOk || !parsed) {
          writeJson(response, 400, { is_success: 0, msg: "bad upstream device request" });
          return;
        }
        const params = parsed;
        if (!expectReqType(params, "2", path) || params.get("userId") !== USER_ID) {
          violation(`${path}: expected reqType=2 and userId=${USER_ID}`);
          writeJson(response, 400, { is_success: 0, msg: "bad device payload" });
          return;
        }

        if (state.forceExpired500713) {
          writeJson(response, 200, { is_success: 500713, msg: "token expired" });
          return;
        }

        const responseHeaders: HeaderMap = {};
        if (state.rotateTokenOnDevices && state.currentToken !== ROTATED_TOKEN) {
          state.currentToken = ROTATED_TOKEN;
          responseHeaders.token = ROTATED_TOKEN;
        }
        writeJson(response, 200, { is_success: 1, data: rawDevices() }, responseHeaders);
        return;
      }

      case P2P_INFO_PATH: {
        const headersOk =
          validateCommonHeaders(request, path) &&
          expectHeader(request, "token", ROTATED_TOKEN, path) &&
          expectHeader(request, "secret", USER_ID, path);
        const parsed = parseForm(request, body, path);
        if (!headersOk || !parsed) {
          writeJson(response, 400, { is_success: 0, msg: "bad upstream p2p request" });
          return;
        }
        if (state.currentToken !== ROTATED_TOKEN) {
          violation(`${path}: token was not rotated before requesting the P2P ticket`);
        }
        const params = parsed;
        if (
          !expectReqType(params, "2", path) ||
          params.get("secret") !== USER_ID ||
          params.get("deviceName") !== P2P_NAME_BABY4 ||
          params.get("productId") !== PRODUCT_BABY4
        ) {
          violation(`${path}: unexpected P2P parameter set`);
          writeJson(response, 400, { is_success: 0, msg: "bad p2p payload" });
          return;
        }
        writeJson(response, 200, {
          is_success: 1,
          data: { _sys_xp2p_info: { value: XP2P_TICKET } },
        });
        return;
      }

      default:
        violation(`${path}: unexpected upstream path`);
        writeJson(response, 404, { is_success: 0, msg: "unknown path" });
    }
  }

  const server = createServer((request, response) => {
    void handleUpstream(request, response).catch(error => {
      violations.push(`upstream handler crashed: ${String(error)}`);
      if (!response.headersSent) {
        writeJson(response, 500, { is_success: 0, msg: "mock upstream crash" });
      } else {
        response.destroy();
      }
    });
  });

  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const origin = await listen(server);
  return {
    origin,
    state,
    calls,
    violations,
    close: (): Promise<void> =>
      closeServer(server, () => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      }),
  };
}

/* ------------------------------------------------------------------ */
/* Mock loopback relay                                                 */
/* ------------------------------------------------------------------ */

async function createRelayMock(): Promise<RelayMock> {
  const streams: RelayStreamRecord[] = [];
  const commandCalls: RelayCommandRecord[] = [];
  const openResponses = new Set<ServerResponse>();
  const timers = new Set<NodeJS.Timeout>();

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (request.method === "GET" && url.pathname === "/live") {
      let resolveClose!: (value: { early: boolean }) => void;
      const closed = new Promise<{ early: boolean }>(resolve => {
        resolveClose = resolve;
      });
      const record: RelayStreamRecord = {
        headers: headerMap(request.headers),
        query: Object.fromEntries(url.searchParams.entries()),
        closed,
      };
      streams.push(record);
      openResponses.add(response);

      response.writeHead(200, {
        "Content-Type": "video/x-flv",
        "Cache-Control": "no-cache, no-store",
      });
      response.write(FLV_HEADER);

      const timer = setInterval(() => {
        if (!response.writableEnded) response.write(Buffer.from("E2E-FLV-TICK"));
      }, 20);
      timer.unref();
      timers.add(timer);

      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        timers.delete(timer);
        openResponses.delete(response);
        resolveClose({ early: !response.writableEnded });
      };
      response.once("close", finish);
      response.once("error", finish);
      return;
    }

    if (request.method === "POST" && url.pathname === "/command") {
      void readBody(request)
        .then(body => {
          let parsed: JsonObject;
          try {
            parsed = JSON.parse(body) as JsonObject;
          } catch {
            response.writeHead(400, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ ok: false, error: "invalid json" }));
            return;
          }
          commandCalls.push({ headers: headerMap(request.headers), body, json: parsed });
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ ok: true, response: '{"LED":"1"}' }));
        })
        .catch(() => {
          if (!response.headersSent) response.writeHead(500);
          response.end();
        });
      return;
    }

    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: "unknown relay path" }));
  });

  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const destroyStreams = (): void => {
    for (const timer of timers) clearInterval(timer);
    timers.clear();
    for (const response of openResponses) response.destroy();
    openResponses.clear();
  };

  const origin = await listen(server);
  return {
    origin,
    streams,
    commandCalls,
    destroyStreams,
    close: async (): Promise<void> => {
      destroyStreams();
      await closeServer(server, () => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      });
    },
  };
}

/* ------------------------------------------------------------------ */
/* Cookie jar / gateway harness                                        */
/* ------------------------------------------------------------------ */

function setCookieHeaders(headers: Headers): string[] {
  const withGetter = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetter.getSetCookie === "function") return withGetter.getSetCookie();
  const raw = headers.get("set-cookie");
  return raw ? [raw] : [];
}

class CookieJar {
  private readonly values = new Map<string, string>();

  update(headers: Headers): void {
    for (const setCookie of setCookieHeaders(headers)) {
      const [pair = "", ...attributes] = setCookie.split(";");
      const equals = pair.indexOf("=");
      if (equals <= 0) continue;
      const name = pair.slice(0, equals).trim();
      const value = pair.slice(equals + 1).trim();
      const lowerAttributes = attributes.join(";").toLowerCase();
      if (
        value.length === 0 ||
        lowerAttributes.includes("max-age=0") ||
        lowerAttributes.includes("expires=thu, 01 jan 1970")
      ) {
        this.values.delete(name);
        continue;
      }
      this.values.set(name, value);
    }
  }

  header(): string | undefined {
    if (this.values.size === 0) return undefined;
    return [...this.values.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

interface Harness {
  app: FastifyInstance;
  gatewayOrigin: string;
  upstream: UpstreamMock;
  relay: RelayMock;
  jar: CookieJar;
  clock: { value: number };
  clientControllers: Set<AbortController>;
  cleanup: () => Promise<void>;
}

const activeHarnesses: Harness[] = [];

async function startHarness(): Promise<Harness> {
  let upstream: UpstreamMock | undefined;
  let relay: RelayMock | undefined;
  let app: FastifyInstance | undefined;

  try {
    upstream = await createUpstreamMock();
    relay = await createRelayMock();

    const clock = { value: CLOCK_START };
    app = await buildApp({
      upstreamOrigin: upstream.origin,
      relayOrigin: relay.origin,
      nowFn: () => clock.value,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });

    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("gateway did not bind a TCP port");
    const gatewayOrigin = `http://127.0.0.1:${(address as AddressInfo).port}`;

    const harness: Harness = {
      app,
      gatewayOrigin,
      upstream,
      relay,
      jar: new CookieJar(),
      clock,
      clientControllers: new Set<AbortController>(),
      cleanup: async (): Promise<void> => {
        for (const controller of harness.clientControllers) {
          try {
            controller.abort();
          } catch {
            // Aborting is best-effort; teardown must never throw.
          }
        }
        harness.clientControllers.clear();
        relay?.destroyStreams();

        try {
          harness.app.server.closeAllConnections();
          await withTimeout(harness.app.close(), 1_500, "gateway close").catch(() => undefined);
        } catch {
          // Fastify may already be closed by a forced connection shutdown.
        }

        await Promise.allSettled([relay?.close(), upstream?.close()]);
      },
    };
    activeHarnesses.push(harness);
    return harness;
  } catch (error) {
    relay?.destroyStreams();
    await Promise.allSettled([relay?.close(), upstream?.close()]);
    if (app) await withTimeout(app.close(), 1_000, "failed gateway close").catch(() => undefined);
    throw error;
  }
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness) await harness.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* Real browser-ish HTTP client                                        */
/* ------------------------------------------------------------------ */

async function apiFetch(h: Harness, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const cookie = h.jar.header();
  if (cookie) headers.set("cookie", cookie);

  const controller = new AbortController();
  h.clientControllers.add(controller);
  const response = await fetch(new URL(path, h.gatewayOrigin), {
    ...init,
    headers,
    signal: controller.signal,
  });
  h.jar.update(response.headers);
  return response;
}

async function rawFetch(
  h: Harness,
  path: string,
  cookie: string | undefined,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("cookie", cookie);

  const controller = new AbortController();
  h.clientControllers.add(controller);
  return fetch(new URL(path, h.gatewayOrigin), {
    ...init,
    headers,
    signal: controller.signal,
  });
}

async function openStream(
  h: Harness,
  path: string,
): Promise<{ response: Response; controller: AbortController }> {
  const headers = new Headers({ accept: "video/x-flv,*/*" });
  const cookie = h.jar.header();
  if (cookie) headers.set("cookie", cookie);

  const controller = new AbortController();
  h.clientControllers.add(controller);
  const response = await fetch(new URL(path, h.gatewayOrigin), {
    headers,
    signal: controller.signal,
  });
  return { response, controller };
}

function jsonRequest(value: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  };
}

async function readJson(response: Response): Promise<JsonObject> {
  return JSON.parse(await response.text()) as JsonObject;
}

async function readFirstFlvChunk(response: Response): Promise<Buffer> {
  expect(response.status).toBe(200);
  expect(response.body).not.toBeNull();
  const reader = response.body?.getReader();
  if (!reader) throw new Error("streaming response had no body reader");
  const result = await withTimeout(reader.read(), 2_000, "first FLV chunk");
  expect(result.done).toBe(false);
  if (result.done || !result.value) throw new Error("stream ended before the first FLV chunk");
  return Buffer.from(result.value);
}

function sidCookieFrom(response: Response): string {
  const sid = setCookieHeaders(response.headers).find(cookie => cookie.startsWith("sid="));
  if (!sid) throw new Error("login response did not set a sid cookie");
  return sid;
}

async function loginWithSms(h: Harness): Promise<void> {
  const sms = await apiFetch(
    h,
    "/api/auth/send-sms",
    jsonRequest({
      phone: PHONE,
      captcha: {
        captchaId: CAPTCHA_ID,
        lotNumber: CAPTCHA_LOT,
        captchaOutput: CAPTCHA_OUTPUT,
        passToken: CAPTCHA_PASS_TOKEN,
        genTime: CAPTCHA_GEN_TIME,
      },
    }),
  );
  expect(sms.status).toBe(200);
  expect(await readJson(sms)).toEqual({ ok: true });

  const login = await apiFetch(
    h,
    "/api/auth/login",
    jsonRequest({ phone: PHONE, pwd: PASSWORD, code: SMS_CODE }),
  );
  expect(login.status).toBe(200);
  expect(await readJson(login)).toEqual({ ok: true, displayName: DISPLAY_NAME });
}

async function loginAndLoadDevices(h: Harness): Promise<void> {
  await loginWithSms(h);
  const devices = await apiFetch(h, "/api/devices");
  expect(devices.status).toBe(200);
  await devices.arrayBuffer();
  expect(h.upstream.state.currentToken).toBe(ROTATED_TOKEN);
}

/* ------------------------------------------------------------------ */
/* 1. Real static SPA serving                                          */
/* ------------------------------------------------------------------ */

describe("static SPA over real TCP", () => {
  it("serves index.html and the Captcha4 asset from web/dist", async () => {
    const h = await startHarness();

    const index = await apiFetch(h, "/");
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type") ?? "").toContain("text/html");
    const html = await index.text();
    expect(html).toContain('id="app"');
    expect(html).toContain("/ct4.js");

    const captcha = await apiFetch(h, "/ct4.js");
    expect(captcha.status).toBe(200);
    expect(captcha.headers.get("content-type") ?? "").toMatch(/javascript|ecmascript/i);
    const script = await captcha.text();
    expect(script.length).toBeGreaterThan(100);
    expect(script).toContain("Captcha4");
  });
});

/* ------------------------------------------------------------------ */
/* 2. Full happy path                                                  */
/* ------------------------------------------------------------------ */

describe("full browser-to-gateway-to-upstream-to-relay journey", () => {
  it("runs SMS login, device whitelist, token rotation, live streaming and every control", async () => {
    const h = await startHarness();

    // Unauthenticated first.
    const anonymousMe = await apiFetch(h, "/api/auth/me");
    expect(anonymousMe.status).toBe(401);
    expect(await readJson(anonymousMe)).toEqual({ ok: false, reason: "unauthorized" });

    // Login without a code hits the real upstream 500616 and maps to 403.
    const smsRequired = await apiFetch(
      h,
      "/api/auth/login",
      jsonRequest({ phone: PHONE, pwd: PASSWORD }),
    );
    expect(smsRequired.status).toBe(403);
    expect(await readJson(smsRequired)).toMatchObject({
      ok: false,
      reason: "sms_verification_required",
    });

    // Real Captcha4 SMS call; the mock upstream checks the pre-login headers and exact fields.
    const sms = await apiFetch(
      h,
      "/api/auth/send-sms",
      jsonRequest({
        phone: PHONE,
        captcha: {
          captchaId: CAPTCHA_ID,
          lotNumber: CAPTCHA_LOT,
          captchaOutput: CAPTCHA_OUTPUT,
          passToken: CAPTCHA_PASS_TOKEN,
          genTime: CAPTCHA_GEN_TIME,
        },
      }),
    );
    expect(sms.status).toBe(200);
    expect(await readJson(sms)).toEqual({ ok: true });
    const smsCall = h.upstream.calls.find(call => call.path === SMS_PATH);
    expect(smsCall?.headers.token).toBe("");
    expect(smsCall?.headers.secret).toBe("");
    expect(smsCall?.params).toMatchObject({
      type: "5",
      reqType: "1",
      phone: PHONE,
      captchaId: CAPTCHA_ID,
      lotNumber: CAPTCHA_LOT,
      captchaOutput: CAPTCHA_OUTPUT,
      passToken: CAPTCHA_PASS_TOKEN,
      genTime: CAPTCHA_GEN_TIME,
    });

    // SMS login: HttpOnly/SameSite=Strict sid cookie, no upstream identifiers in the body.
    const login = await apiFetch(
      h,
      "/api/auth/login",
      jsonRequest({ phone: PHONE, pwd: PASSWORD, code: SMS_CODE }),
    );
    expect(login.status).toBe(200);
    const loginText = await login.text();
    expect(JSON.parse(loginText)).toEqual({ ok: true, displayName: DISPLAY_NAME });
    expect(loginText).not.toContain(INITIAL_TOKEN);
    expect(loginText).not.toContain(USER_ID);

    const sidCookie = sidCookieFrom(login);
    expect(sidCookie).toMatch(/;\s*HttpOnly/i);
    expect(sidCookie).toMatch(/;\s*SameSite=Strict/i);
    expect(sidCookie).toMatch(/;\s*Path=\//i);

    // Devices are rebuilt through the whitelist; the raw device secret must never appear.
    const devicesResponse = await apiFetch(h, "/api/devices");
    expect(devicesResponse.status).toBe(200);
    const devicesText = await devicesResponse.text();
    const devicesBody = JSON.parse(devicesText) as { ok: boolean; devices: JsonObject[] };
    expect(devicesBody.ok).toBe(true);
    expect(devicesBody.devices).toHaveLength(2);

    const baby4 = devicesBody.devices.find(device => device.deviceId === DEVICE_BABY4);
    expect(baby4).toEqual({
      deviceId: DEVICE_BABY4,
      deviceName: "宝宝房",
      p2pDeviceName: P2P_NAME_BABY4,
      online: true,
      onlineStatus: "online",
      deviceType: "30",
      productId: PRODUCT_BABY4,
      protocol: "tencent",
      canControl: true,
    });
    expect(Object.keys(baby4 ?? {}).sort()).toEqual(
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
    expect(devicesText).not.toContain(DEVICE_SECRET);
    expect(devicesText).not.toContain("deviceSecrect");
    expect(devicesText).not.toContain("RAW_DEVICE_TOKEN_MUST_STRIP");
    expect(devicesText).not.toContain("RAW_XP2P_MUST_STRIP");
    expect(devicesText).not.toContain("RAW_EXTRA_MUST_STRIP");

    const tutk = devicesBody.devices.find(device => device.deviceId === DEVICE_TUTK);
    expect(tutk).toMatchObject({ deviceId: DEVICE_TUTK, protocol: "tutk" });

    // The upstream rotated the process-local token on the device response.
    expect(h.upstream.state.currentToken).toBe(ROTATED_TOKEN);
    const deviceCall = h.upstream.calls.find(call => call.path === DEVICE_LIST_PATH);
    expect(deviceCall?.headers.token).toBe(INITIAL_TOKEN);
    expect(deviceCall?.headers.secret).toBe(USER_ID);
    expect(deviceCall?.params.reqType).toBe("2");

    // Live authorization for the Tencent baby4 device.
    const live = await apiFetch(h, `/api/devices/${DEVICE_BABY4}/live?quality=high`);
    expect(live.status).toBe(200);
    const liveText = await live.text();
    const liveBody = JSON.parse(liveText) as {
      ok: boolean;
      mode: string;
      streamUrl: string;
      expiresIn: number;
    };
    expect(liveBody.ok).toBe(true);
    expect(liveBody.mode).toBe("tencent");
    expect(liveBody.expiresIn).toBe(60);
    expect(liveBody.streamUrl).toMatch(
      new RegExp(`^/live/${DEVICE_BABY4}\\.flv\\?grant=[0-9a-f]{32}&quality=high$`),
    );
    expect(liveText).not.toContain(XP2P_TICKET);
    expect(liveText).not.toContain("xp2pInfo");

    // The P2P call must carry the rotated token; the ticket is only used over loopback.
    const p2pCall = h.upstream.calls.find(call => call.path === P2P_INFO_PATH);
    expect(p2pCall?.headers.token).toBe(ROTATED_TOKEN);
    expect(p2pCall?.params).toMatchObject({
      reqType: "2",
      secret: USER_ID,
      deviceName: P2P_NAME_BABY4,
      productId: PRODUCT_BABY4,
    });

    // TUTK devices are listed but explicitly unsupported for streaming.
    const tutkLive = await apiFetch(h, `/api/devices/${DEVICE_TUTK}/live`);
    expect(tutkLive.status).toBe(200);
    expect(await readJson(tutkLive)).toEqual({
      ok: true,
      mode: "tutk",
      reason: "protocol_unsupported",
    });

    // No cookie: rejected before the relay is ever contacted.
    const relayHitsBefore = h.relay.streams.length;
    const noCookie = await rawFetch(h, liveBody.streamUrl, undefined);
    expect(noCookie.status).toBe(401);
    expect(h.relay.streams.length).toBe(relayHitsBefore);

    // Authenticated but unowned device: rejected before the relay is ever contacted.
    const unowned = await apiFetch(h, "/live/DEV-NOT-OWNED.flv");
    expect(unowned.status).toBe(403);
    expect(h.relay.streams.length).toBe(relayHitsBefore);

    // Authorized live stream: real FLV bytes, real chunked response from the relay.
    const liveStream = await openStream(h, liveBody.streamUrl);
    expect(liveStream.response.status).toBe(200);
    expect(liveStream.response.headers.get("content-type") ?? "").toContain("video/x-flv");
    const firstChunk = await readFirstFlvChunk(liveStream.response);
    expect(firstChunk.subarray(0, FLV_HEADER.length).equals(FLV_HEADER)).toBe(true);

    expect(h.relay.streams).toHaveLength(1);
    const relayStream = h.relay.streams[0];
    expect(relayStream?.query).toMatchObject({
      productId: PRODUCT_BABY4,
      deviceName: P2P_NAME_BABY4,
      xp2pInfo: XP2P_TICKET,
      streamPath: `ipc.flv?action=live&channel=0&quality=high&user_args=${DEVICE_BABY4}`,
    });

    // Close this one now; the logout scenario covers server-driven abort separately.
    liveStream.controller.abort();

    // PTZ / night vision / sleep tracking all travel through the real relay HTTP server.
    const commands: ReadonlyArray<{
      payload: JsonObject;
      rawCommand: string;
      expected: string;
    }> = [
      {
        payload: { type: "ptz", direction: "UP" },
        rawCommand: `UYTKZ,UP,${PHONE}`,
        expected: buildXp2pCmdPayload({ type: "ptz", direction: "UP" }, PHONE, DEVICE_SECRET),
      },
      {
        payload: { type: "night_vision", forceIr: true },
        rawCommand: "FORCE_RGB,1",
        expected: buildXp2pCmdPayload({ type: "night_vision", forceIr: true }, PHONE, DEVICE_SECRET),
      },
      {
        payload: { type: "sleep_tracking", enabled: true },
        rawCommand: "SLEEP_TRACKING,1",
        expected: buildXp2pCmdPayload({ type: "sleep_tracking", enabled: true }, PHONE, DEVICE_SECRET),
      },
    ];

    for (const command of commands) {
      const response = await apiFetch(
        h,
        `/api/devices/${DEVICE_BABY4}/command`,
        jsonRequest(command.payload),
      );
      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual({
        ok: true,
        relayed: true,
        confirmed: true,
        message: "设备已确认执行",
      });
    }

    expect(h.relay.commandCalls).toHaveLength(3);
    for (const [index, command] of commands.entries()) {
      const relayed = h.relay.commandCalls[index];
      expect(relayed?.headers["content-type"]).toBe("application/json");
      expect(relayed?.json).toEqual({
        productId: PRODUCT_BABY4,
        deviceName: P2P_NAME_BABY4,
        xp2pInfo: XP2P_TICKET,
        cmdPayload: command.expected,
        rawCommand: command.rawCommand,
      });
      expect(relayed?.json.cmdPayload).not.toContain(command.rawCommand);
    }

    expect(h.upstream.violations).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 3. Cold session: lazy device loading                               */
/* ------------------------------------------------------------------ */

describe("cold session lazy device loading", () => {
  it("authorizes live and command without a prior GET /api/devices", async () => {
    const h = await startHarness();
    await loginWithSms(h);
    expect(h.upstream.calls.filter(call => call.path === DEVICE_LIST_PATH)).toHaveLength(0);

    const live = await apiFetch(h, `/api/devices/${DEVICE_BABY4}/live?quality=super3k`);
    expect(live.status).toBe(200);
    const liveBody = (await readJson(live)) as { streamUrl: string };
    expect(liveBody.streamUrl).toMatch(
      new RegExp(`^/live/${DEVICE_BABY4}\\.flv\\?grant=[0-9a-f]{32}&quality=super3k$`),
    );
    expect(h.upstream.calls.filter(call => call.path === DEVICE_LIST_PATH)).toHaveLength(1);
    expect(h.upstream.state.currentToken).toBe(ROTATED_TOKEN);

    const command = await apiFetch(
      h,
      `/api/devices/${DEVICE_BABY4}/command`,
      jsonRequest({ type: "led", enabled: true }),
    );
    expect(command.status).toBe(200);
    expect(await readJson(command)).toEqual({
      ok: true,
      relayed: true,
      confirmed: true,
      message: "设备已确认执行",
    });
    // The cached whitelist is reused, not re-fetched.
    expect(h.upstream.calls.filter(call => call.path === DEVICE_LIST_PATH)).toHaveLength(1);

    expect(h.relay.commandCalls).toHaveLength(1);
    expect(h.relay.commandCalls[0]?.json).toEqual({
      productId: PRODUCT_BABY4,
      deviceName: P2P_NAME_BABY4,
      xp2pInfo: XP2P_TICKET,
      cmdPayload: buildXp2pCmdPayload({ type: "led", enabled: true }, PHONE, DEVICE_SECRET),
      rawCommand: "SET_LED,1",
    });
    expect(h.upstream.violations).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 4. Exact 60,000 ms grant boundary                                   */
/* ------------------------------------------------------------------ */

describe("playback grant boundary", () => {
  it("accepts 59,999 ms and rejects exactly 60,000 ms without touching the relay", async () => {
    const h = await startHarness();
    await loginAndLoadDevices(h);

    const live = await apiFetch(h, `/api/devices/${DEVICE_BABY4}/live?quality=high`);
    expect(live.status).toBe(200);
    const liveBody = (await readJson(live)) as { streamUrl: string };

    // 1 ms before the boundary the grant is still valid.
    h.clock.value = CLOCK_START + 59_999;
    const before = await openStream(h, liveBody.streamUrl);
    expect(before.response.status).toBe(200);
    const chunk = await readFirstFlvChunk(before.response);
    expect(chunk.subarray(0, FLV_HEADER.length).equals(FLV_HEADER)).toBe(true);
    expect(h.relay.streams).toHaveLength(1);
    before.controller.abort();

    // Exactly at expiresAt the grant is rejected before any relay fetch.
    h.clock.value = CLOCK_START + 60_000;
    const expired = await apiFetch(h, liveBody.streamUrl);
    expect(expired.status).toBe(403);
    expect(await readJson(expired)).toMatchObject({ ok: false, reason: "grant_expired" });
    expect(h.relay.streams).toHaveLength(1);

    expect(h.upstream.violations).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 4. Logout aborts the live relay stream                              */
/* ------------------------------------------------------------------ */

describe("logout while streaming", () => {
  it("tears down the relay response and invalidates the cookie and stream URL", async () => {
    const h = await startHarness();
    await loginAndLoadDevices(h);

    const live = await apiFetch(h, `/api/devices/${DEVICE_BABY4}/live?quality=high`);
    expect(live.status).toBe(200);
    const liveBody = (await readJson(live)) as { streamUrl: string };

    const stream = await openStream(h, liveBody.streamUrl);
    const firstChunk = await readFirstFlvChunk(stream.response);
    expect(firstChunk.subarray(0, FLV_HEADER.length).equals(FLV_HEADER)).toBe(true);
    expect(h.relay.streams).toHaveLength(1);
    const relayStream = h.relay.streams[0];
    if (!relayStream) throw new Error("relay never saw the live request");

    // Reading the first chunk proves the relay response was actually live before logout.
    const startedAt = Date.now();
    const logout = await apiFetch(h, "/api/auth/logout", { method: "POST" });
    expect(logout.status).toBe(204);

    const closed = await withTimeout(relayStream.closed, 2_000, "relay response close after logout");
    const elapsed = Date.now() - startedAt;
    expect(closed.early).toBe(true);
    expect(elapsed).toBeLessThan(2_000);

    const me = await apiFetch(h, "/api/auth/me");
    expect(me.status).toBe(401);
    expect(await readJson(me)).toEqual({ ok: false, reason: "unauthorized" });

    const afterLogout = await apiFetch(h, liveBody.streamUrl);
    expect(afterLogout.status).toBe(401);

    expect(h.upstream.violations).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 5. Upstream 500713 + captured-sid replay                           */
/* ------------------------------------------------------------------ */

describe("upstream session expiry", () => {
  it("destroys the server-side session so replaying the captured sid still gets 401", async () => {
    const h = await startHarness();

    const login = await apiFetch(
      h,
      "/api/auth/login",
      jsonRequest({ phone: PHONE, pwd: PASSWORD, code: SMS_CODE }),
    );
    expect(login.status).toBe(200);
    await login.text();
    const capturedSidPair = sidCookieFrom(login).split(";")[0] ?? "";

    h.upstream.state.forceExpired500713 = true;
    const expired = await apiFetch(h, "/api/devices");
    expect(expired.status).toBe(401);
    expect(await readJson(expired)).toEqual({
      ok: false,
      reason: "session_expired",
      message: "登录已过期，请重新登录",
    });

    // Replay the raw cookie outside the jar: server-side destruction is what rejects it.
    const replay = await rawFetch(h, "/api/auth/me", capturedSidPair);
    expect(replay.status).toBe(401);
    expect(await readJson(replay)).toEqual({ ok: false, reason: "unauthorized" });

    expect(h.upstream.violations).toEqual([]);
  });
});
