/**
 * In-memory browser sessions and gadget ownership.
 *
 * Every piece of upstream state lives only in this process: the Simshine `token`, the numeric
 * `USERUID`, fetched `xp2pInfo` tickets and any device secret never leave the gateway. Browsers
 * only ever hold an opaque `sid` cookie.
 */
import { randomBytes } from "node:crypto";

import type { DeviceItem, PlaybackGrant, UpstreamCredentials } from "./types.js";

/** Idle lifetime of a browser session. */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1_000;

export interface SessionOptions {
  nowFn?: () => number;
}

/** Creates an unguessable opaque session identifier. */
export function createSessionId(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * One logged-in browser. Holds upstream credentials, the authorized device whitelist,
 * live-playback grants and the controllers of all currently open relay streams.
 */
export class Session {
  /** Official API token; rotates whenever an upstream response carries a new `token` header. */
  token: string;
  private _tokenVersion = 0;
  private _destroyed = false;
  readonly userId: string;
  readonly phone: string;
  readonly displayName: string;
  readonly uniqueDevice: string;

  readonly createdAt: number;
  lastSeenAt: number;

  /** Device whitelist the account is allowed to access (`deviceId -> DeviceItem`). */
  private readonly devices = new Map<string, DeviceItem>();
  /** Active, unexpired playback grants (`deviceId -> grant`). */
  private readonly grants = new Map<string, PlaybackGrant>();
  /** AbortControllers for every open FLV relay stream owned by this session. */
  readonly activeStreams = new Set<AbortController>();

  private readonly nowFn: () => number;

  constructor(
    credentials: UpstreamCredentials,
    options: SessionOptions = {},
    private readonly id: string = createSessionId(),
  ) {
    this.token = credentials.token;
    this.userId = credentials.userId;
    this.phone = credentials.phone;
    this.displayName = credentials.displayName;
    this.uniqueDevice = credentials.uniqueDevice;
    this.nowFn = options.nowFn ?? Date.now;
    this.createdAt = this.nowFn();
    this.lastSeenAt = this.createdAt;
  }

  get sid(): string {
    return this.id;
  }

  /** True once the session was logged out or invalidated by an upstream `500713`. */
  get isDestroyed(): boolean {
    return this._destroyed;
  }

  /** Monotonic counter incremented on every accepted token rotation. */
  get tokenVersion(): number {
    return this._tokenVersion;
  }

  /**
   * Refreshes the token only when the upstream actually rotated it.
   *
   * `expectedVersion` is the {@link tokenVersion} observed *before* the request was sent. A
   * response that started against an older version is stale and must never overwrite a token
   * rotated by a newer in-flight response. Returns whether the token was applied.
   */
  updateToken(nextToken: string | null | undefined, expectedVersion?: number): boolean {
    if (this._destroyed) return false;
    if (typeof nextToken !== "string" || nextToken.trim().length === 0) return false;
    if (expectedVersion !== undefined && expectedVersion < this._tokenVersion) return false;
    this.token = nextToken;
    this._tokenVersion += 1;
    return true;
  }

  /** Replaces the cached device whitelist. No-op after {@link destroy}. */
  cacheDevices(devices: readonly DeviceItem[]): void {
    if (this._destroyed) return;
    this.devices.clear();
    for (const device of devices) this.devices.set(device.deviceId, device);
  }

  /** Lifecycle-contract alias for {@link cacheDevices}. */
  setDevices(devices: readonly DeviceItem[]): void {
    this.cacheDevices(devices);
  }

  listDevices(): DeviceItem[] {
    return [...this.devices.values()].map(device => ({ ...device }));
  }

  getDevice(deviceId: string): DeviceItem | undefined {
    return this.devices.get(deviceId);
  }

  ownsDevice(deviceId: string): boolean {
    return this.devices.has(deviceId);
  }

  setGrant(grant: PlaybackGrant): void {
    if (this._destroyed) return;
    this.grants.set(grant.deviceId, grant);
  }

  /** Returns the grant only while it is still valid; expired grants are dropped. */
  getValidGrant(deviceId: string): PlaybackGrant | undefined {
    const grant = this.grants.get(deviceId);
    if (!grant) return undefined;
    if (this.nowFn() >= grant.expiresAt) {
      this.grants.delete(deviceId);
      return undefined;
    }
    return grant;
  }

  touch(): void {
    this.lastSeenAt = this.nowFn();
  }

  isExpired(ttlMs: number = SESSION_TTL_MS): boolean {
    return this.nowFn() - this.lastSeenAt >= ttlMs;
  }

  /**
   * Registers an active relay stream and returns its idempotent cleanup function.
   *
   * A request that resumes after an `await` may find the session already destroyed (logout or
   * upstream `500713`). In that case the controller is aborted immediately and the returned
   * cleanup is a no-op, so an orphaned stream can never keep running after the session dies.
   */
  registerStream(controller: AbortController): () => void {
    if (this._destroyed) {
      try {
        controller.abort();
      } catch {
        // AbortController.abort() does not throw in Node, but cleanup must never fail.
      }
      return () => {};
    }
    this.activeStreams.add(controller);
    return () => this.unregisterStream(controller);
  }

  unregisterStream(controller: AbortController): void {
    this.activeStreams.delete(controller);
  }

  /** Invalidates the session forever: clears grants and aborts every active relay stream. */
  destroy(): void {
    this._destroyed = true;
    this.grants.clear();
    this.abortAllStreams();
  }

  /** Immediately aborts every relay fetch owned by this session. */
  abortAllStreams(): void {
    const streams = [...this.activeStreams];
    this.activeStreams.clear();
    for (const controller of streams) {
      try {
        controller.abort();
      } catch {
        // AbortController.abort() does not throw in Node, but never let cleanup fail logout.
      }
    }
  }
}

/** Opaque-cookie -> Session registry. Expired sessions are aborted and dropped on access. */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly nowFn: () => number;
  private readonly ttlMs: number;

  constructor(options: { nowFn?: () => number; ttlMs?: number } = {}) {
    this.nowFn = options.nowFn ?? Date.now;
    this.ttlMs = options.ttlMs ?? SESSION_TTL_MS;
  }

  create(credentials: UpstreamCredentials): Session {
    const session = new Session(credentials, { nowFn: this.nowFn });
    this.sessions.set(session.sid, session);
    return session;
  }

  /** Returns a live session and refreshes its idle timer; drops (and aborts) expired ones. */
  get(sid: string | undefined | null): Session | null {
    if (!sid) return null;
    const session = this.sessions.get(sid);
    if (!session) return null;
    if (session.isDestroyed || session.isExpired(this.ttlMs)) {
      this.destroy(sid);
      return null;
    }
    session.touch();
    return session;
  }

  /** Aborts active streams, forgets the session and returns whether it existed. */
  destroy(sid: string | undefined | null): boolean {
    if (!sid) return false;
    const session = this.sessions.get(sid);
    if (!session) return false;
    session.destroy();
    this.sessions.delete(sid);
    return true;
  }

  get size(): number {
    return this.sessions.size;
  }
}
