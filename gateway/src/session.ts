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

  /** Refreshes the token only when the upstream actually rotated it. */
  updateToken(token: string | null | undefined): void {
    if (typeof token === "string" && token.length > 0) this.token = token;
  }

  /** Replaces the cached device whitelist. */
  cacheDevices(devices: readonly DeviceItem[]): void {
    this.devices.clear();
    for (const device of devices) this.devices.set(device.deviceId, device);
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

  registerStream(controller: AbortController): void {
    this.activeStreams.add(controller);
  }

  unregisterStream(controller: AbortController): void {
    this.activeStreams.delete(controller);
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
    if (session.isExpired(this.ttlMs)) {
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
    session.abortAllStreams();
    this.sessions.delete(sid);
    return true;
  }

  get size(): number {
    return this.sessions.size;
  }
}
