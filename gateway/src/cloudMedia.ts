/**
 * Cloud media (OSS snapshots / moment videos): SSRF-guarded fetch, prefix decryption and a
 * per-session temp-file LRU.
 *
 * Security model:
 * - The browser only ever holds an opaque `mediaId`. The OSS `url` and the `secretName`
 *   decryption key live inside the `Session` ({@link CloudMediaRef}) and never cross the HTTP
 *   boundary.
 * - Only `https:` URLs on the Simshine / Aliyun OSS domains are fetched, redirects are refused
 *   and the production fetcher resolves the hostname through a guarded `dns.lookup` that rejects
 *   private, loopback, link-local and IPv4-mapped IPv6 addresses *before* connecting.
 * - Downloads are capped at {@link MAX_CLOUD_MEDIA_BYTES} while streaming, decrypted in memory
 *   and written atomically (temp file + rename, `0600`) into a `0700` per-session directory.
 * - `CloudMediaStore` keeps at most {@link DEFAULT_MAX_FILES} / {@link DEFAULT_MAX_BYTES} of
 *   decrypted files (LRU) and shares one in-flight download between concurrent Range / save
 *   requests for the same `mediaId`.
 */
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { chmodSync, existsSync, mkdtempSync, promises as fs, rmSync, unlinkSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";

import { decryptCloudMedia } from "./crypto.js";
import type { CloudMediaKind } from "./types.js";
import {
  buildBasicAuthHeader,
  ensureWebdavDirectories,
  WebdavError,
  type ResolvedWebdavConfig,
} from "./webdav.js";

/** Server-side handle bound to an opaque `mediaId` inside one session. */
export interface CloudMediaRef {
  mediaId: string;
  deviceId: string;
  /** OSS object URL (never exposed to the browser). */
  url: string;
  /** `secretName`: prefix key for {@link decryptCloudMedia}; empty for unencrypted objects. */
  secretName: string;
  kind: CloudMediaKind;
  /** Download name offered to the browser / used for WebDAV & Samba saves. */
  filename: string;
  eventTime: string;
}

/** Streaming download cap: 100 MiB per object. */
export const MAX_CLOUD_MEDIA_BYTES = 100 * 1024 * 1024;

/** Default LRU bounds of one session's decrypted-media cache: 10 files / 256 MiB. */
export const DEFAULT_MAX_FILES = 10;
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Length of the scrambled header (`decryptBaby`): one marker byte + four-byte blocks. Objects
 * whose first byte is not `secretName[2]` are plaintext and pass through untouched; the length
 * can be overridden per store via {@link CloudMediaStoreOptions.prefixLen}.
 */
export const DEFAULT_CLOUD_PREFIX_LEN = 1 + 4 * 16;

/** Only Simshine / Aliyun OSS hosts may ever be contacted for media. */
export const ALLOWED_CLOUD_MEDIA_HOST_RE = /^([a-z0-9-]+\.)*(aliyuncs\.com|simshine\.cn)$/;

/** Content types the gateway is willing to serve for a cloud object. */
export const SAFE_CLOUD_MIME: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "application/octet-stream",
]);

/** Error with an HTTP status and a browser-facing `reason`. */
export class CloudMediaError extends Error {
  override readonly name = "CloudMediaError";
  readonly status: number;
  readonly reason: string;

  constructor(message: string, status: number, reason: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

/* ------------------------------------------------------------ SSRF guard */

function ipv4ToBytes(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isPrivateIPv4Octets(o: readonly number[]): boolean {
  const [a = 0, b = 0] = o;
  if (a === 0 || a === 10 || a === 127) return true; // this-network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24 (TEST-NET-1)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

/** Expands an IPv6 literal (with `::` and embedded IPv4) into 16 bytes. */
function ipv6ToBytes(ip: string): Uint8Array | null {
  const zone = ip.indexOf("%");
  const text = zone === -1 ? ip : ip.slice(0, zone);
  const compression = text.indexOf("::");
  if (compression !== -1 && text.indexOf("::", compression + 1) !== -1) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const groups: number[] = [];
    const pieces = part.split(":");
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index] as string;
      if (piece.includes(".")) {
        if (index !== pieces.length - 1) return null;
        const octets = ipv4ToBytes(piece);
        if (!octets) return null;
        groups.push(((octets[0] as number) << 8) | (octets[1] as number));
        groups.push(((octets[2] as number) << 8) | (octets[3] as number));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
      groups.push(Number.parseInt(piece, 16));
    }
    return groups;
  };

  const head = compression === -1 ? text : text.slice(0, compression);
  const tail = compression === -1 ? "" : text.slice(compression + 2);
  const headGroups = parseGroups(head);
  const tailGroups = parseGroups(tail);
  if (!headGroups || !tailGroups) return null;
  if (compression === -1 && headGroups.length !== 8) return null;
  if (compression !== -1 && headGroups.length + tailGroups.length >= 8) return null;

  const bytes = new Uint8Array(16);
  let cursor = 0;
  for (const group of headGroups) {
    bytes[cursor] = (group >> 8) & 0xff;
    bytes[cursor + 1] = group & 0xff;
    cursor += 2;
  }
  cursor = 16 - tailGroups.length * 2;
  for (const group of tailGroups) {
    bytes[cursor] = (group >> 8) & 0xff;
    bytes[cursor + 1] = group & 0xff;
    cursor += 2;
  }
  return bytes;
}

function isPrivateIPv6Bytes(b: Uint8Array): boolean {
  const zeroRange = (from: number, to: number): boolean => b.subarray(from, to).every(byte => byte === 0);
  const embeddedIpv4 = (offset: number): boolean =>
    isPrivateIPv4Octets([b[offset] as number, b[offset + 1] as number, b[offset + 2] as number, b[offset + 3] as number]);

  if (zeroRange(0, 16)) return true; // unspecified ::
  if (zeroRange(0, 15) && b[15] === 1) return true; // loopback ::1
  // ::ffff:0:0/96 IPv4-mapped and 64:ff9b::/96 NAT64: judge by the embedded IPv4 address.
  if (zeroRange(0, 10) && b[10] === 0xff && b[11] === 0xff) return embeddedIpv4(12);
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeroRange(4, 12)) {
    return embeddedIpv4(12);
  }
  // 2002::/16 (6to4) embeds the IPv4 address in bytes 2..5; 2001::/32 (Teredo) tunnels to it.
  if (b[0] === 0x20 && b[1] === 0x02) return embeddedIpv4(2);
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true;
  if (b[0] === 0x01 && b[1] === 0x00 && zeroRange(2, 8)) return true; // 100::/64 discard-only
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32 documentation
  if (((b[0] as number) & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (b[0] === 0xfe && ((b[1] as number) & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xff) return true; // ff00::/8 multicast
  return false;
}

/**
 * True for every address a browser-side attacker could point at to reach the gateway host's own
 * network: private, loopback, link-local, CGNAT, multicast, reserved, unspecified, IPv4-mapped
 * IPv6 and the embedded-IPv4 transition ranges. Non-IP strings count as private.
 */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const octets = ipv4ToBytes(ip);
    return octets ? isPrivateIPv4Octets(octets) : true;
  }
  if (family === 6) {
    const bytes = ipv6ToBytes(ip);
    return bytes ? isPrivateIPv6Bytes(bytes) : true;
  }
  return true;
}

/**
 * Parses and validates a cloud media URL: `https:` only, no userinfo, default port, and a
 * hostname inside the Simshine / Aliyun OSS allowlist. Throws {@link CloudMediaError} (422).
 */
export function validateCloudMediaUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CloudMediaError("云端媒体地址无效", 422, "media_url_rejected");
  }
  if (url.protocol !== "https:") {
    throw new CloudMediaError("云端媒体地址仅允许 https", 422, "media_url_rejected");
  }
  if (url.username || url.password) {
    throw new CloudMediaError("云端媒体地址不允许携带凭证", 422, "media_url_rejected");
  }
  if (url.port && url.port !== "443") {
    throw new CloudMediaError("云端媒体地址端口不允许", 422, "media_url_rejected");
  }
  const hostname = url.hostname.toLowerCase();
  if (isIP(hostname) !== 0 || !ALLOWED_CLOUD_MEDIA_HOST_RE.test(hostname)) {
    throw new CloudMediaError("云端媒体地址不在允许的域名范围内", 422, "media_url_rejected");
  }
  return url;
}

type DnsLookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * `dns.lookup` replacement for `https.request`: every resolved address is checked with
 * {@link isPrivateAddress} before the socket is opened, so a hostname that resolves to a
 * private address (DNS rebinding included) fails at connect time.
 */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  const lookup = dnsLookup as unknown as (
    name: string,
    opts: LookupOptions,
    cb: DnsLookupCallback,
  ) => void;
  lookup(hostname, options, (err, address, family) => {
    if (err) {
      callback(err, "", 0);
      return;
    }
    if (Array.isArray(address)) {
      const publicAddresses = address.filter(entry => !isPrivateAddress(entry.address));
      if (publicAddresses.length === 0) {
        callback(
          Object.assign(new Error(`blocked private address for ${hostname}`), { code: "ESSRFBLOCKED" }),
          "",
          0,
        );
        return;
      }
      callback(null, publicAddresses, family);
      return;
    }
    if (isPrivateAddress(address)) {
      callback(
        Object.assign(new Error(`blocked private address for ${hostname}`), { code: "ESSRFBLOCKED" }),
        "",
        0,
      );
      return;
    }
    callback(null, address, family);
  });
};

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

/**
 * Production media fetcher (`typeof fetch` so tests can inject a fake): `https.request` with
 * {@link guardedLookup}, no redirect following (3xx is an error, like `redirect: "error"`).
 */
export const secureCloudMediaFetch: typeof fetch = async (input, init) => {
  const raw = input instanceof Request ? input.url : String(input);
  const url = validateCloudMediaUrl(raw);
  const signal = init?.signal ?? undefined;

  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const req = httpsRequest(
      {
        protocol: "https:",
        hostname: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { Accept: "image/*,video/*,*/*", "User-Agent": "okhttp/4.12.0" },
        lookup: guardedLookup,
        signal,
      },
      res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new CloudMediaError("云端媒体地址返回了重定向，已拒绝", 502, "media_fetch_failed"));
          return;
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
        }
        const noBody = status === 204 || status === 205 || status === 304;
        const body = noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        resolve(new Response(body, { status, statusText: res.statusMessage, headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
};

/* ---------------------------------------------------------- media bytes */

/**
 * Downloads the object with a streaming byte cap. OSS `403`/`404` mean the signed URL expired,
 * which the browser can only fix by refreshing the list (410 `media_expired`).
 */
export async function fetchCloudMediaBytes(
  fetchFn: typeof fetch,
  url: URL,
  signal?: AbortSignal,
): Promise<{ data: Buffer; contentType: string }> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "image/*,video/*,*/*" },
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new CloudMediaError("云端媒体下载失败", 502, "media_fetch_failed");
  }

  if (response.status === 403 || response.status === 404) {
    void response.body?.cancel().catch(() => {});
    throw new CloudMediaError("云端媒体已过期，请刷新列表", 410, "media_expired");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new CloudMediaError(`云端媒体下载失败（HTTP ${response.status}）`, 502, "media_fetch_failed");
  }

  const declaredLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_CLOUD_MEDIA_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new CloudMediaError("云端媒体超过大小上限", 502, "media_too_large");
  }

  const chunks: Buffer[] = [];
  let received = 0;
  const body = response.body;
  if (body) {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > MAX_CLOUD_MEDIA_BYTES) {
          await reader.cancel().catch(() => {});
          throw new CloudMediaError("云端媒体超过大小上限", 502, "media_too_large");
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
  }

  return { data: Buffer.concat(chunks, received), contentType: response.headers.get("content-type") ?? "" };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ISO_BOX_TYPES: ReadonlySet<string> = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide", "uuid", "pnot"]);

/** Magic-byte sniffing restricted to {@link SAFE_CLOUD_MIME}; the declared type is only a fallback. */
export function detectCloudMediaMime(buf: Buffer, declared = ""): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (buf.length >= 12 && ISO_BOX_TYPES.has(buf.toString("ascii", 4, 8))) return "video/mp4";
  const normalized = declared.split(";")[0]?.trim().toLowerCase() ?? "";
  return SAFE_CLOUD_MIME.has(normalized) ? normalized : "application/octet-stream";
}

/** Strips the scrambled prefix (or passes plaintext through); maps native failures to 502. */
export function decryptCloudMediaBuffer(buf: Buffer, secretName: string, prefixLen = DEFAULT_CLOUD_PREFIX_LEN): Buffer {
  try {
    return decryptCloudMedia(buf, prefixLen, secretName);
  } catch {
    throw new CloudMediaError("云端媒体解密失败", 502, "media_decrypt_failed");
  }
}

export function extensionForMime(mime: string): string {
  switch (mime) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "video/mp4":
      return "mp4";
    default:
      return "bin";
  }
}

/** Replaces (or appends) the extension of a download filename. */
export function withExtension(filename: string, ext: string): string {
  const base = filename.replace(/\.[A-Za-z0-9]{1,5}$/, "");
  return `${base}.${ext}`;
}

/** `hmbb-cloud-<eventTime compact>-<id>.<ext>` from a list entry; ASCII-only, path-safe. */
export function buildCloudMediaFilename(id: string, eventTime: string, kind: CloudMediaKind): string {
  const stamp = eventTime.replace(/[^0-9]/g, "").slice(0, 14) || "0";
  const safeId = id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "media";
  return `hmbb-cloud-${stamp}-${safeId}.${kind === "video" ? "mp4" : "jpg"}`;
}

/* ------------------------------------------------------------- store */

/** A decrypted, cached cloud object ready to be streamed. */
export interface CachedCloudMedia {
  mediaId: string;
  path: string;
  mime: string;
  size: number;
  /** {@link CloudMediaRef.filename} with the extension matching the detected MIME. */
  filename: string;
}

export interface CloudMediaStoreOptions {
  /** Parent for the `0700` temp directory, default `os.tmpdir()`. */
  tmpRoot?: string;
  maxFiles?: number;
  maxBytes?: number;
  /** Scrambled-header length for {@link decryptCloudMedia}. */
  prefixLen?: number;
}

/**
 * Per-session cache of decrypted cloud media on disk.
 *
 * - `fetch()` deduplicates concurrent downloads of the same `mediaId` and refreshes the LRU
 *   position of hits.
 * - Entries are evicted oldest-first once `maxFiles` / `maxBytes` are exceeded.
 * - `destroy()` removes the whole directory; the owner (`Session.destroy()`) calls it.
 */
export class CloudMediaStore {
  private readonly dir: string;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private readonly prefixLen: number;
  /** Insertion order = LRU order (oldest first). */
  private readonly files = new Map<string, CachedCloudMedia>();
  private readonly inflight = new Map<string, Promise<CachedCloudMedia>>();
  private totalBytes = 0;
  private destroyed = false;

  constructor(options: CloudMediaStoreOptions = {}) {
    this.dir = mkdtempSync(path.join(options.tmpRoot ?? os.tmpdir(), "hmbb-cloud-media-"));
    try {
      chmodSync(this.dir, 0o700); // mkdtemp already creates 0700; make the invariant explicit
    } catch {
      // Keep going: the directory is still private to this process.
    }
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
    this.maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.prefixLen = options.prefixLen ?? DEFAULT_CLOUD_PREFIX_LEN;
  }

  get directory(): string {
    return this.dir;
  }

  get fileCount(): number {
    return this.files.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Returns the cached object, downloading + decrypting it at most once per `mediaId`. */
  fetch(ref: CloudMediaRef, fetchFn: typeof fetch, signal?: AbortSignal): Promise<CachedCloudMedia> {
    if (this.destroyed) {
      return Promise.reject(new CloudMediaError("会话已结束", 401, "session_expired"));
    }
    const hit = this.files.get(ref.mediaId);
    if (hit && existsSync(hit.path)) {
      this.files.delete(ref.mediaId);
      this.files.set(ref.mediaId, hit);
      return Promise.resolve(hit);
    }
    if (hit) {
      this.totalBytes -= hit.size;
      this.files.delete(ref.mediaId);
    }
    const pending = this.inflight.get(ref.mediaId);
    if (pending) return pending;

    const task = this.download(ref, fetchFn, signal).finally(() => {
      this.inflight.delete(ref.mediaId);
    });
    this.inflight.set(ref.mediaId, task);
    return task;
  }

  private async download(
    ref: CloudMediaRef,
    fetchFn: typeof fetch,
    signal?: AbortSignal,
  ): Promise<CachedCloudMedia> {
    // Validation happens before any network I/O so a rejected URL never reaches the fetcher.
    const url = validateCloudMediaUrl(ref.url);
    const { data, contentType } = await fetchCloudMediaBytes(fetchFn, url, signal);
    const plain = decryptCloudMediaBuffer(data, ref.secretName, this.prefixLen);
    const mime = detectCloudMediaMime(plain, contentType);
    const filename = withExtension(ref.filename, extensionForMime(mime));

    if (this.destroyed) {
      throw new CloudMediaError("会话已结束", 401, "session_expired");
    }

    // Atomic publish: write a sibling temp file (0600) and rename it into place.
    const mediaId = ref.mediaId.replace(/[^A-Za-z0-9_-]/g, "");
    const finalPath = path.join(this.dir, `${mediaId}.${extensionForMime(mime)}`);
    const tempPath = path.join(this.dir, `.${mediaId}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await fs.writeFile(tempPath, plain, { mode: 0o600 });
      await fs.rename(tempPath, finalPath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      if (this.destroyed) throw new CloudMediaError("会话已结束", 401, "session_expired");
      throw error;
    }

    const previous = this.files.get(ref.mediaId);
    if (previous) this.totalBytes -= previous.size;
    const entry: CachedCloudMedia = { mediaId: ref.mediaId, path: finalPath, mime, size: plain.length, filename };
    this.files.set(ref.mediaId, entry);
    this.totalBytes += entry.size;
    this.evictLru();
    return entry;
  }

  private removeEntry(mediaId: string, entry: CachedCloudMedia): void {
    this.files.delete(mediaId);
    this.totalBytes -= entry.size;
    try {
      unlinkSync(entry.path);
    } catch {
      // Already gone; nothing to clean up.
    }
  }

  /** Oldest-first eviction until the file-count / byte budgets are met. */
  private evictLru(): void {
    while (this.files.size > 1 && (this.files.size > this.maxFiles || this.totalBytes > this.maxBytes)) {
      const oldest = this.files.entries().next().value as [string, CachedCloudMedia] | undefined;
      if (!oldest) break;
      this.removeEntry(oldest[0], oldest[1]);
    }
  }

  /** Drops one cached object (used when its ref leaves the session's mediaId registry). */
  drop(mediaId: string): void {
    const entry = this.files.get(mediaId);
    if (entry) this.removeEntry(mediaId, entry);
  }

  /** Removes the temp directory and every cached file. No-op when already destroyed. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.files.clear();
    this.totalBytes = 0;
    try {
      rmSync(this.dir, { recursive: true, force: true });
    } catch {
      // Best effort: the OS tmp cleaner handles leftovers.
    }
  }
}

/* ------------------------------------------------------------- ranges */

/** Inclusive byte range to serve. */
export interface HttpByteRange {
  start: number;
  end: number;
}

export type RangeParseResult =
  | { kind: "none" }
  | { kind: "range"; range: HttpByteRange }
  /** Malformed or unsatisfiable (`start >= size`, inverted, zero suffix): answer `416`. */
  | { kind: "unsatisfiable" };

/**
 * Single-range parser for `Range: bytes=...`: closed (`0-3`), open-ended (`4-`) and suffix
 * (`-4`, i.e. the last four bytes) forms. End is clamped to `size - 1`.
 */
export function parseRangeHeader(header: string | undefined | null, size: number): RangeParseResult {
  if (header === undefined || header === null || header.trim().length === 0) return { kind: "none" };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { kind: "unsatisfiable" };
  const [, startText, endText] = match as unknown as [string, string, string];
  if (startText.length === 0 && endText.length === 0) return { kind: "unsatisfiable" };

  if (startText.length === 0) {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return { kind: "unsatisfiable" };
    const length = Math.min(suffix, size);
    return { kind: "range", range: { start: size - length, end: size - 1 } };
  }

  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start >= size) return { kind: "unsatisfiable" };
  let end = size - 1;
  if (endText.length > 0) {
    const requested = Number(endText);
    if (!Number.isSafeInteger(requested) || requested < start) return { kind: "unsatisfiable" };
    end = Math.min(requested, size - 1);
  }
  return { kind: "range", range: { start, end } };
}

/* -------------------------------------------------------------- webdav */

export interface WebdavStreamUploadResult {
  remotePath: string;
  bytes: number;
}

/**
 * `uploadFlvStreamToWebdav` for arbitrary cloud objects: same `MKCOL` + streaming `PUT` flow,
 * but with the object's real `contentType` instead of a hard-coded `video/x-flv`.
 */
export async function uploadStreamToWebdav(
  fetchFn: typeof fetch,
  config: ResolvedWebdavConfig,
  dirSegments: readonly string[],
  filename: string,
  stream: Readable,
  contentType: string,
  signal?: AbortSignal,
): Promise<WebdavStreamUploadResult> {
  const authHeader = buildBasicAuthHeader(config.username, config.password);
  await ensureWebdavDirectories(fetchFn, config.baseUrl, dirSegments, authHeader, signal);

  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  stream.on("error", err => counter.destroy(err));
  stream.pipe(counter);

  const fileSegments = [...dirSegments.filter(Boolean), filename];
  const fileUrl = new URL(fileSegments.map(segment => encodeURIComponent(segment)).join("/"), config.baseUrl);
  const headers: Record<string, string> = { "Content-Type": contentType };
  if (authHeader) headers.Authorization = authHeader;

  let response: Response;
  try {
    response = await fetchFn(fileUrl, {
      method: "PUT",
      headers,
      body: Readable.toWeb(counter) as unknown as NonNullable<RequestInit["body"]>,
      // Required by Node/undici when streaming a ReadableStream request body.
      duplex: "half",
      signal,
    } as RequestInit & { duplex: "half" });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new WebdavError("上传至 WebDAV 失败，请检查网络连接", 502);
  }

  if (response.status === 401 || response.status === 403) {
    throw new WebdavError("WebDAV 认证失败，请检查用户名和密码", response.status);
  }
  if (!response.ok) {
    throw new WebdavError(`WebDAV 上传失败（HTTP ${response.status}）`, response.status);
  }
  return { remotePath: `/${fileSegments.join("/")}`, bytes };
}
