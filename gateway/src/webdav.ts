/**
 * Streaming WebDAV client for saving bounded FLV playback clips directly from the local gateway
 * to a user-configured WebDAV server (Alist, Synology/QNAP NAS, Nextcloud, Nginx, etc.).
 *
 * Credentials stay strictly in gateway memory or per-request payloads from localhost and are never
 * logged or returned in API responses.
 */
import { Readable, Transform, type TransformCallback } from "node:stream";

export interface WebdavEnvDefaults {
  url: string;
  username: string;
  password: string;
  basePath: string;
}

export interface WebdavConfigInput {
  url?: string;
  username?: string;
  password?: string;
  basePath?: string;
  useServerConfig?: boolean;
}

export interface ResolvedWebdavConfig {
  baseUrl: URL;
  username: string;
  password: string;
  basePath: string;
}

export class WebdavError extends Error {
  override readonly name = "WebdavError";
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export function readWebdavEnvDefaults(env: NodeJS.ProcessEnv = process.env): WebdavEnvDefaults {
  return {
    url: (env.WEBDAV_URL ?? "").trim(),
    username: (env.WEBDAV_USER ?? "").trim(),
    password: env.WEBDAV_PASS ?? "",
    basePath: normalizeBasePath(env.WEBDAV_BASE_PATH ?? "/hmbb-playback"),
  };
}

export function normalizeBasePath(raw: string): string {
  const segments = raw
    .split("/")
    .map(s => s.trim())
    .filter(s => s.length > 0 && s !== "." && s !== "..");
  return segments.length === 0 ? "" : `/${segments.join("/")}`;
}

export function sanitizePathSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\.{2,}/g, "_")
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

export function resolveWebdavConfig(
  input: WebdavConfigInput | undefined,
  envDefaults: WebdavEnvDefaults,
): ResolvedWebdavConfig {
  const useServer = Boolean(input?.useServerConfig) || (!input?.url?.trim() && envDefaults.url.length > 0);
  const rawUrl = useServer ? envDefaults.url : (input?.url ?? "").trim();
  if (!rawUrl) {
    throw new WebdavError("请先填写 WebDAV 服务器地址", 400);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WebdavError("WebDAV 服务器地址格式无效", 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WebdavError("WebDAV 地址仅支持 http 或 https 协议", 400);
  }
  // Ensure trailing slash on base URL so relative directory joins never drop the last segment.
  if (!parsed.pathname.endsWith("/")) {
    parsed.pathname = `${parsed.pathname}/`;
  }

  const username = useServer ? envDefaults.username : (input?.username ?? "").trim();
  const password = useServer ? envDefaults.password : (input?.password ?? "");
  const basePath = normalizeBasePath(
    (input?.basePath?.trim() ? input.basePath : useServer ? envDefaults.basePath : "/hmbb-playback") ||
      "/hmbb-playback",
  );

  return { baseUrl: parsed, username, password, basePath };
}

export function buildBasicAuthHeader(username: string, password: string): string | undefined {
  if (!username && !password) return undefined;
  const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
  return `Basic ${encoded}`;
}

function joinWebdavPath(baseUrl: URL, segments: readonly string[]): URL {
  const encoded = segments.map(s => encodeURIComponent(s)).join("/");
  return new URL(encoded, baseUrl);
}

/**
 * Ensures each directory segment exists on the WebDAV server via sequential `MKCOL` calls.
 * Ignores 405/409/301/302 (directory already exists on standard servers) and fails fast on 401/403.
 */
export async function ensureWebdavDirectories(
  fetchFn: typeof fetch,
  baseUrl: URL,
  dirSegments: readonly string[],
  authHeader: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const accumulated: string[] = [];
  for (const segment of dirSegments) {
    if (!segment) continue;
    accumulated.push(segment);
    const dirUrl = new URL(`${accumulated.map(s => encodeURIComponent(s)).join("/")}/`, baseUrl);
    const headers: Record<string, string> = {};
    if (authHeader) headers.Authorization = authHeader;

    let response: Response;
    try {
      response = await fetchFn(dirUrl, { method: "MKCOL", headers, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new WebdavError("无法连接 WebDAV 服务器", 502);
    }

    if (response.status === 401 || response.status === 403) {
      throw new WebdavError("WebDAV 认证失败，请检查用户名和密码", response.status);
    }
    // 201 Created, 200 OK, 405 Method Not Allowed (already exists), 409/301/302 are acceptable.
    if (
      response.status >= 400 &&
      response.status !== 405 &&
      response.status !== 409
    ) {
      throw new WebdavError(`创建 WebDAV 目录失败（HTTP ${response.status}）`, response.status);
    }
  }
}

export async function testWebdavConnection(
  fetchFn: typeof fetch,
  config: ResolvedWebdavConfig,
  signal?: AbortSignal,
): Promise<void> {
  const authHeader = buildBasicAuthHeader(config.username, config.password);
  const headers: Record<string, string> = { Depth: "0" };
  if (authHeader) headers.Authorization = authHeader;

  let response: Response;
  try {
    response = await fetchFn(config.baseUrl, { method: "PROPFIND", headers, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new WebdavError("无法连接 WebDAV 服务器", 502);
  }

  if (response.status === 401 || response.status === 403) {
    throw new WebdavError("WebDAV 认证失败，请检查用户名和密码", response.status);
  }
  // Some servers reject PROPFIND with 405; fall back to OPTIONS to check reachability + auth.
  if (response.status === 405) {
    const optHeaders: Record<string, string> = {};
    if (authHeader) optHeaders.Authorization = authHeader;
    const optRes = await fetchFn(config.baseUrl, { method: "OPTIONS", headers: optHeaders, signal });
    if (optRes.status === 401 || optRes.status === 403) {
      throw new WebdavError("WebDAV 认证失败，请检查用户名和密码", optRes.status);
    }
    if (!optRes.ok) {
      throw new WebdavError(`WebDAV 服务器返回异常（HTTP ${optRes.status}）`, optRes.status);
    }
    return;
  }

  if (!response.ok && response.status !== 207) {
    throw new WebdavError(`WebDAV 服务器返回异常（HTTP ${response.status}）`, response.status);
  }
}

export interface WebdavUploadResult {
  remotePath: string;
  bytes: number;
}

export async function uploadFlvStreamToWebdav(
  fetchFn: typeof fetch,
  config: ResolvedWebdavConfig,
  dirSegments: readonly string[],
  filename: string,
  flvStream: Readable,
  signal?: AbortSignal,
): Promise<WebdavUploadResult> {
  const authHeader = buildBasicAuthHeader(config.username, config.password);
  await ensureWebdavDirectories(fetchFn, config.baseUrl, dirSegments, authHeader, signal);

  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  flvStream.on("error", err => counter.destroy(err));
  flvStream.pipe(counter);

  const fileSegments = [...dirSegments, filename];
  const fileUrl = joinWebdavPath(config.baseUrl, fileSegments);
  const headers: Record<string, string> = {
    "Content-Type": "video/x-flv",
  };
  if (authHeader) headers.Authorization = authHeader;

  const webBody = Readable.toWeb(counter) as unknown as NonNullable<RequestInit["body"]>;
  let response: Response;
  try {
    response = await fetchFn(fileUrl, {
      method: "PUT",
      headers,
      body: webBody,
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

  return {
    remotePath: `/${fileSegments.join("/")}`,
    bytes,
  };
}
