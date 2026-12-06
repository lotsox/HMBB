/**
 * Gateway entry point.
 *
 * `buildApp()` is dependency-injectable so the whole HTTP surface can be unit-tested with a fake
 * upstream/relay `fetch`, a fake clock and a loopback relay origin. Running this file directly
 * listens on `127.0.0.1:19000` and, when a built web client exists, serves it from the same
 * origin so the browser's HttpOnly `sid` cookie just works.
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";

import {
  DEFAULT_RELAY_ORIGIN,
} from "./media.js";
import { registerRoutes } from "./routes.js";
import type { SambaEnvDefaults, SambaRunner } from "./samba.js";
import { SessionStore } from "./session.js";
import {
  defaultStateDir,
  loadOrCreateUniqueDevice,
  loadPersistedSessions,
  savePersistedSessions,
} from "./state.js";
import { UpstreamClient } from "./upstream.js";
import type { WebdavEnvDefaults } from "./webdav.js";

export const DEFAULT_PORT = 19000;
export const DEFAULT_HOST = "127.0.0.1";

export interface BuildAppDeps {
  /** Injected for tests; defaults to the global `fetch`. */
  fetchFn?: typeof fetch;
  /**
   * Injected for tests; defaults to the SSRF-guarded `https.request` fetcher for cloud
   * snapshots / moments (OSS). Separate from `fetchFn` so the guard cannot be bypassed.
   */
  mediaFetchFn?: typeof fetch;
  /** Parent directory for per-session decrypted cloud-media temp dirs (tests). */
  cloudMediaTmpRoot?: string;
  /** Loopback XP2P relay origin, default `http://127.0.0.1:19001`. */
  relayOrigin?: string;
  /** Official Simshine API origin, default {@link UPSTREAM_ORIGIN}. */
  upstreamOrigin?: string;
  /** Injected clock for playback-grant/session-expiry tests. */
  nowFn?: () => number;
  /** Optional Fastify logger (off by default so tests stay quiet). */
  logger?: boolean;
  /** Optional WebDAV env defaults (injected in tests). */
  webdavEnv?: WebdavEnvDefaults;
  /** Optional Samba env defaults and subprocess runner (injected in tests). */
  sambaEnv?: SambaEnvDefaults;
  sambaRunner?: SambaRunner;
  /** Optional directory for persisting `uniqueDevice` and active sessions across restarts. */
  stateDir?: string;
}

function webDistDirectory(): string {
  return fileURLToPath(new URL("../../web/dist/", import.meta.url));
}

/**
 * Builds the fully wired Fastify application. The caller owns `app.close()`.
 */
export async function buildApp(deps: BuildAppDeps = {}): Promise<FastifyInstance> {
  const nowFn = deps.nowFn ?? Date.now;
  const fetchFn = deps.fetchFn ?? fetch;
  const relayOrigin = deps.relayOrigin ?? DEFAULT_RELAY_ORIGIN;

  const app = Fastify({ logger: deps.logger ?? false });

  await app.register(cookie);

  const stateDir = deps.stateDir?.trim() || undefined;
  let flushTimer: NodeJS.Timeout | undefined;
  const flushSessions = (): void => {
    if (!stateDir) return;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    try {
      savePersistedSessions(stateDir, sessions.exportRecords());
    } catch {
      // keep gateway responsive if disk write fails
    }
  };
  const scheduleFlush = (): void => {
    if (!stateDir || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      flushSessions();
    }, 50);
    flushTimer.unref?.();
  };

  const sessions = new SessionStore({
    nowFn,
    onChange: scheduleFlush,
    cloudMediaTmpRoot: deps.cloudMediaTmpRoot,
  });
  if (stateDir) {
    sessions.restore(loadPersistedSessions(stateDir));
  }
  const uniqueDevice = stateDir ? loadOrCreateUniqueDevice(stateDir) : undefined;
  const upstream = new UpstreamClient({
    fetchFn,
    nowFn,
    baseUrl: deps.upstreamOrigin,
    uniqueDevice,
  });

  app.addHook("onClose", async () => {
    flushSessions();
  });

  registerRoutes(app, {
    sessions,
    upstream,
    relayOrigin,
    fetchFn,
    mediaFetchFn: deps.mediaFetchFn,
    nowFn,
    webdavEnv: deps.webdavEnv,
    sambaEnv: deps.sambaEnv,
    sambaRunner: deps.sambaRunner,
  });

  app.setErrorHandler((error, request, reply) => {
    request.log.error(error);
    if (reply.sent) return;
    void reply.code(500).send({ ok: false, reason: "internal_error", message: "网关内部错误" });
  });

  const distDir = webDistDirectory();
  if (existsSync(`${distDir}index.html`)) {
    await app.register(fastifyStatic, {
      root: distDir,
      prefix: "/",
      index: ["index.html"],
    });
  }

  return app;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(entry).href === import.meta.url;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const port = Number.parseInt(process.env.PORT ?? String(DEFAULT_PORT), 10);
  const host = process.env.HOST ?? DEFAULT_HOST;
  const relayOrigin = process.env.RELAY_ORIGIN?.trim() || DEFAULT_RELAY_ORIGIN;
  const app = await buildApp({ relayOrigin, stateDir: defaultStateDir() });
  await app.listen({ port: Number.isFinite(port) ? port : DEFAULT_PORT, host });
}

if (isDirectExecution()) {
  main().catch(error => {
    console.error("[gateway] failed to start:", error);
    process.exitCode = 1;
  });
}
