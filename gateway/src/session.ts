/**
 * In-memory browser sessions and gadget ownership.
 *
 * Every piece of upstream state lives only in this process: the Simshine `token`, the numeric
 * `USERUID`, fetched `xp2pInfo` tickets and any device secret never leave the gateway. Browsers
 * only ever hold an opaque `sid` cookie.
 */
import { randomBytes } from "node:crypto";

import { CloudMediaStore, type CloudMediaRef } from "./cloudMedia.js";
import type { PersistedSessionRecord } from "./state.js";
import type { DeviceItem, PlaybackGrant, UpstreamCredentials } from "./types.js";

/** Idle lifetime of a browser session. */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1_000;

/** Upper bound of opaque cloud `mediaId`s kept per session; the oldest entry is dropped first. */
export const MAX_CLOUD_MEDIA_REFS = 2000;

export interface SessionOptions {
  nowFn?: () => number;
  createdAt?: number;
  lastSeenAt?: number;
  onTokenRotate?: () => void;
  /** Parent directory for the session's decrypted cloud-media temp dir (tests). */
  cloudMediaTmpRoot?: string;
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
  /**
   * Camera control keys (`deviceId -> deviceSecrect`) of the current device snapshot. Kept next
   * to {@link devices} so both are replaced together; never exposed through {@link listDevices}.
   */
  private readonly deviceSecrets = new Map<string, string>();
  /** Monotonic counter handed to every device refresh ({@link beginDeviceRefresh}). */
  private deviceSnapshotSeq = 0;
  /** Sequence of the newest refresh whose snapshot was applied; older answers are discarded. */
  private appliedDeviceSnapshotSeq = 0;
  /** True once the upstream device whitelist has been fetched for this login. */
  hasLoadedDevices = false;
  /** Active, unexpired playback grants keyed by their unique `grantId`. */
  private readonly grants = new Map<string, PlaybackGrant>();
  /** Latest grant per device, used only when `/live/...` omits `?grant=`. */
  private readonly latestGrantIds = new Map<string, string>();
  /** AbortControllers for every open FLV relay stream owned by this session. */
  readonly activeStreams = new Set<AbortController>();
  /**
   * Opaque `mediaId -> CloudMediaRef` registry for cloud snapshots / moments (bounded FIFO,
   * {@link MAX_CLOUD_MEDIA_REFS}). The OSS URL and `secretName` key live only here.
   */
  private readonly cloudMedia = new Map<string, CloudMediaRef>();
  /** Temp-file cache of decrypted cloud media; created on first use, removed by {@link destroy}. */
  private cloudMediaStore: CloudMediaStore | undefined;

  private readonly nowFn: () => number;
  private readonly onTokenRotate?: () => void;
  private readonly cloudMediaTmpRoot: string | undefined;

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
    this.onTokenRotate = options.onTokenRotate;
    this.cloudMediaTmpRoot = options.cloudMediaTmpRoot;
    this.createdAt = options.createdAt ?? this.nowFn();
    this.lastSeenAt = options.lastSeenAt ?? this.createdAt;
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
    if (typeof nextToken !== "string") return false;
    const trimmed = nextToken.trim();
    if (trimmed.length === 0) return false;
    if (expectedVersion !== undefined && expectedVersion < this._tokenVersion) return false;
    // A concurrent response carrying the SAME token is not a rotation: bumping the version here
    // would make a genuinely rotated token look stale and get rejected by a later response.
    if (trimmed === this.token) return false;
    this.token = trimmed;
    this._tokenVersion += 1;
    this.onTokenRotate?.();
    return true;
  }

  /**
   * Opens a new device refresh and returns its sequence number for {@link cacheDevices}.
   *
   * Refreshes run concurrently (e.g. two tabs calling `GET /api/devices`); the number lets the
   * session tell which answer is the newest, so an older request that finishes late is dropped
   * instead of resurrecting removed devices or stale control keys.
   */
  beginDeviceRefresh(): number {
    return ++this.deviceSnapshotSeq;
  }

  /**
   * Replaces the cached device whitelist (and, when given, the matching control keys).
   *
   * A sequenced call (`refreshSeq` from {@link beginDeviceRefresh}) is discarded when a newer
   * refresh has already been applied; an unsequenced (legacy) call counts as the newest snapshot.
   * Secrets are only ever stored for devices present in the very same snapshot, and keys of
   * devices that disappeared are pruned even when the call carries no secret map.
   *
   * Returns whether the snapshot was applied. No-op returning `false` after {@link destroy}.
   */
  cacheDevices(
    devices: readonly DeviceItem[],
    deviceSecrets?: ReadonlyMap<string, string>,
    refreshSeq?: number,
  ): boolean {
    if (this._destroyed) return false;
    if (refreshSeq !== undefined) {
      if (refreshSeq < this.appliedDeviceSnapshotSeq) return false;
      this.appliedDeviceSnapshotSeq = refreshSeq;
    } else {
      this.appliedDeviceSnapshotSeq = ++this.deviceSnapshotSeq;
    }
    this.hasLoadedDevices = true;

    // One synchronous block: no await between clearing and refilling, so no other request can
    // ever observe an empty or half-applied whitelist.
    this.devices.clear();
    for (const device of devices) this.devices.set(device.deviceId, device);

    if (deviceSecrets !== undefined) {
      this.deviceSecrets.clear();
      for (const [deviceId, secret] of deviceSecrets) {
        if (this.devices.has(deviceId) && secret.trim().length > 0) {
          this.deviceSecrets.set(deviceId, secret);
        }
      }
    } else {
      for (const deviceId of [...this.deviceSecrets.keys()]) {
        if (!this.devices.has(deviceId)) this.deviceSecrets.delete(deviceId);
      }
    }
    return true;
  }

  /** Lifecycle-contract alias for {@link cacheDevices}. */
  setDevices(devices: readonly DeviceItem[], deviceSecrets?: ReadonlyMap<string, string>): void {
    this.cacheDevices(devices, deviceSecrets);
  }

  /** Browser-safe copies of the whitelist; control keys are never part of a {@link DeviceItem}. */
  listDevices(): DeviceItem[] {
    return [...this.devices.values()].map(device => ({ ...device }));
  }

  getDevice(deviceId: string): DeviceItem | undefined {
    return this.devices.get(deviceId);
  }

  /** Server-side camera control key of one owned device (`undefined` after {@link destroy}). */
  getDeviceSecret(deviceId: string): string | undefined {
    if (this._destroyed) return undefined;
    return this.deviceSecrets.get(deviceId);
  }

  /**
   * Looks up an owned device together with its control key from the same snapshot, so a command
   * can never be encrypted with a key that belongs to a different device list state.
   */
  getDeviceWithSecret(deviceId: string): { device: DeviceItem; secret: string | undefined } | undefined {
    if (this._destroyed) return undefined;
    const device = this.devices.get(deviceId);
    if (!device) return undefined;
    return { device, secret: this.deviceSecrets.get(deviceId) };
  }

  ownsDevice(deviceId: string): boolean {
    return this.devices.has(deviceId);
  }

  /**
   * Stores a playback grant under a fresh random `grantId` and returns that id.
   *
   * Grants are never keyed by device: two tabs may request the same camera concurrently and each
   * keeps its own quality/ticket until it expires. The latest grant per device is also remembered
   * as a fallback for `/live/:deviceId.flv` requests that omit `?grant=`.
   */
  setGrant(grant: PlaybackGrant): string {
    if (this._destroyed) return "";
    const grantId = randomBytes(16).toString("hex");
    this.grants.set(grantId, grant);
    this.latestGrantIds.set(grant.deviceId, grantId);
    return grantId;
  }

  /**
   * Returns a grant only while it is valid, still belongs to `deviceId`, and has not expired.
   *
   * The device check is what isolates concurrent tabs: a grant minted for one device can never be
   * replayed against another device of the same account.
   */
  getGrantById(grantId: string, deviceId: string): PlaybackGrant | undefined {
    const grant = this.grants.get(grantId);
    if (!grant) return undefined;
    if (grant.deviceId !== deviceId) return undefined;
    if (this.nowFn() >= grant.expiresAt) {
      this.grants.delete(grantId);
      if (this.latestGrantIds.get(deviceId) === grantId) this.latestGrantIds.delete(deviceId);
      return undefined;
    }
    return grant;
  }

  /** Returns the latest grant for a device only while it is still valid. */
  getValidGrant(deviceId: string): PlaybackGrant | undefined {
    const grantId = this.latestGrantIds.get(deviceId);
    if (!grantId) return undefined;
    const grant = this.grants.get(grantId);
    if (!grant) {
      this.latestGrantIds.delete(deviceId);
      return undefined;
    }
    if (this.nowFn() >= grant.expiresAt) {
      this.grants.delete(grantId);
      this.latestGrantIds.delete(deviceId);
      return undefined;
    }
    return grant;
  }

  touch(): void {
    this.lastSeenAt = this.nowFn();
  }

  /* ------------------------------------------------------------- cloud media */

  /**
   * Binds one cloud snapshot / moment to a fresh unguessable `mediaId` and returns it. Entries
   * beyond {@link MAX_CLOUD_MEDIA_REFS} evict the oldest ones (and their cached files). Returns
   * `""` after {@link destroy}.
   */
  registerCloudMedia(ref: Omit<CloudMediaRef, "mediaId">): string {
    if (this._destroyed) return "";
    const mediaId = randomBytes(16).toString("hex");
    this.cloudMedia.set(mediaId, { ...ref, mediaId });
    while (this.cloudMedia.size > MAX_CLOUD_MEDIA_REFS) {
      const oldest = this.cloudMedia.keys().next().value;
      if (oldest === undefined) break;
      this.cloudMedia.delete(oldest);
      this.cloudMediaStore?.drop(oldest);
    }
    return mediaId;
  }

  /** Copy of the ref behind `mediaId` (`undefined` when unknown or after {@link destroy}). */
  getCloudMedia(mediaId: string): CloudMediaRef | undefined {
    if (this._destroyed) return undefined;
    const ref = this.cloudMedia.get(mediaId);
    return ref ? { ...ref } : undefined;
  }

  get cloudMediaRefCount(): number {
    return this.cloudMedia.size;
  }

  /** Lazily created temp-file cache for decrypted cloud media; `undefined` once destroyed. */
  getCloudMediaStore(): CloudMediaStore | undefined {
    if (this._destroyed) return undefined;
    if (!this.cloudMediaStore) {
      this.cloudMediaStore = new CloudMediaStore({ tmpRoot: this.cloudMediaTmpRoot });
    }
    return this.cloudMediaStore;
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

  /**
   * Invalidates the session forever: forgets the whitelist and every control key, clears grants
   * and cloud media handles, unlinks all cached decrypted media and aborts every active stream.
   */
  destroy(): void {
    this._destroyed = true;
    this.devices.clear();
    this.deviceSecrets.clear();
    this.grants.clear();
    this.latestGrantIds.clear();
    this.cloudMedia.clear();
    this.cloudMediaStore?.destroy();
    this.cloudMediaStore = undefined;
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
  private readonly onChange?: () => void;
  private readonly cloudMediaTmpRoot: string | undefined;

  constructor(
    options: { nowFn?: () => number; ttlMs?: number; onChange?: () => void; cloudMediaTmpRoot?: string } = {},
  ) {
    this.nowFn = options.nowFn ?? Date.now;
    this.ttlMs = options.ttlMs ?? SESSION_TTL_MS;
    this.onChange = options.onChange;
    this.cloudMediaTmpRoot = options.cloudMediaTmpRoot;
  }

  create(credentials: UpstreamCredentials): Session {
    const session = new Session(credentials, {
      nowFn: this.nowFn,
      onTokenRotate: () => this.onChange?.(),
      cloudMediaTmpRoot: this.cloudMediaTmpRoot,
    });
    this.sessions.set(session.sid, session);
    this.onChange?.();
    return session;
  }

  restore(records: readonly PersistedSessionRecord[]): number {
    let restored = 0;
    for (const r of records) {
      const session = new Session(
        {
          token: r.token,
          userId: r.userId,
          phone: r.phone,
          displayName: r.displayName,
          uniqueDevice: r.uniqueDevice,
        },
        {
          nowFn: this.nowFn,
          createdAt: r.createdAt,
          lastSeenAt: r.lastSeenAt,
          onTokenRotate: () => this.onChange?.(),
          cloudMediaTmpRoot: this.cloudMediaTmpRoot,
        },
        r.sid,
      );
      if (session.isExpired(this.ttlMs)) continue;
      this.sessions.set(session.sid, session);
      restored += 1;
    }
    return restored;
  }

  exportRecords(): PersistedSessionRecord[] {
    const out: PersistedSessionRecord[] = [];
    for (const s of this.sessions.values()) {
      if (s.isDestroyed || s.isExpired(this.ttlMs)) continue;
      out.push({
        sid: s.sid,
        token: s.token,
        userId: s.userId,
        phone: s.phone,
        displayName: s.displayName,
        uniqueDevice: s.uniqueDevice,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
      });
    }
    return out;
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
    this.onChange?.();
    return true;
  }

  get size(): number {
    return this.sessions.size;
  }
}
