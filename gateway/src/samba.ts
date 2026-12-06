/**
 * Streaming Samba (SMB2/SMB3) client backed by `/usr/bin/smbclient`.
 *
 * Security & atomicity invariants:
 * - Credentials are never placed on CLI `argv`; they are written to a `0600` auth file inside a
 *   `0700` temporary directory (`-A <path>`) and unlinked in `finally`.
 * - `useServerConfig` and caller-supplied share settings are strictly mutually exclusive so server
 *   credentials can never be sent to an arbitrary caller-supplied host.
 * - Clips are uploaded to a hidden temporary filename (`.hmbb-tmp-<hex>.flv`) and atomically
 *   renamed (`rename <tmp> <final> -f`) only after streaming succeeds with non-zero bytes.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";

import { normalizeBasePath } from "./webdav.js";

export interface SambaEnvDefaults {
  share: string;
  username: string;
  password: string;
  domain: string;
  basePath: string;
  port?: number;
}

export interface SambaConfigInput {
  share?: string;
  username?: string;
  password?: string;
  domain?: string;
  basePath?: string;
  useServerConfig?: boolean;
}

export interface ResolvedSambaConfig {
  host: string;
  port: number;
  shareName: string;
  service: string;
  username: string;
  password: string;
  domain: string;
  basePath: string;
}

export class SambaError extends Error {
  override readonly name = "SambaError";
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export interface SambaExecOptions {
  service: string;
  port: number;
  username: string;
  password: string;
  domain: string;
  command: string;
  stdinStream?: Readable;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SambaExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type SambaRunner = (options: SambaExecOptions) => Promise<SambaExecResult>;

const SAFE_HOST_RE = /^[A-Za-z0-9.\-:\[\]]+$/;
const SAFE_SHARE_RE = /^[A-Za-z0-9._\-$ ]+$/;
const UNSAFE_CMD_CHARS_RE = /["';\\`\n\r\0]/;
const MAX_OUTPUT_BYTES = 64 * 1024;

export function readSambaEnvDefaults(env: NodeJS.ProcessEnv = process.env): SambaEnvDefaults {
  const rawPort = Number.parseInt(env.SAMBA_PORT ?? "", 10);
  return {
    share: (env.SAMBA_SHARE ?? "").trim(),
    username: (env.SAMBA_USER ?? "").trim(),
    password: env.SAMBA_PASS ?? "",
    domain: (env.SAMBA_DOMAIN ?? "").trim(),
    basePath: normalizeBasePath(env.SAMBA_BASE_PATH ?? "/hmbb-playback"),
    port: Number.isFinite(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : undefined,
  };
}

function assertNoControlNewlines(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new SambaError(`${label}包含非法控制字符`, 400);
  }
}

export function sanitizeSambaSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"'`;`<>|\u0000-\u001f]/g, "_")
    .replace(/\.{2,}/g, "_")
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Parses `//host/share[/sub/dir]`, `smb://host[:port]/share[/sub/dir]`, or `\\host\share[\sub\dir]`
 * into `{ host, port, shareName, service, subPath }`.
 */
export function parseSambaShare(
  rawShare: string,
  defaultPort = 445,
): { host: string; port: number; shareName: string; service: string; subPath: string } {
  const trimmed = rawShare.trim();
  if (!trimmed) {
    throw new SambaError("请填写 Samba 共享路径（如 //192.168.1.10/baby）", 400);
  }
  assertNoControlNewlines(trimmed, "Samba 共享路径");

  let normalized = trimmed.replaceAll("\\", "/");
  let port = defaultPort;

  if (/^smb:\/\//i.test(normalized)) {
    let url: URL;
    try {
      url = new URL(normalized);
    } catch {
      throw new SambaError("Samba 共享地址格式无效", 400);
    }
    if (!url.hostname) {
      throw new SambaError("Samba 共享地址缺少主机名", 400);
    }
    if (url.port) {
      const parsedPort = Number.parseInt(url.port, 10);
      if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        throw new SambaError("Samba 端口无效", 400);
      }
      port = parsedPort;
    }
    const parts = url.pathname
      .split("/")
      .filter(Boolean)
      .map(p => decodeURIComponent(p));
    if (parts.length === 0) {
      throw new SambaError("Samba 共享路径至少需包含 smb://主机/共享名", 400);
    }
    normalized = `//${url.hostname}/${parts.join("/")}`;
  }

  const withoutSlashes = normalized.replace(/^\/+/, "");
  const segments = withoutSlashes.split("/").filter(Boolean);
  if (segments.length < 2) {
    throw new SambaError("Samba 共享路径至少需包含 //主机/共享名", 400);
  }

  let host = segments[0]!;
  const shareName = segments[1]!;
  const subSegments = segments.slice(2);

  // Handle `//host:port/share` when not using `smb://`
  const hostPortMatch = /^([A-Za-z0-9.\-]+):(\d{1,5})$/.exec(host);
  if (hostPortMatch) {
    const parsedPort = Number.parseInt(hostPortMatch[2]!, 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new SambaError("Samba 端口无效", 400);
    }
    host = hostPortMatch[1]!;
    port = parsedPort;
  }

  if (!SAFE_HOST_RE.test(host) || host.includes("..")) {
    throw new SambaError("Samba 主机名格式无效", 400);
  }
  if (!SAFE_SHARE_RE.test(shareName) || shareName === "." || shareName === ".." || UNSAFE_CMD_CHARS_RE.test(shareName)) {
    throw new SambaError("Samba 共享名格式无效", 400);
  }
  for (const seg of subSegments) {
    if (seg === "." || seg === ".." || UNSAFE_CMD_CHARS_RE.test(seg)) {
      throw new SambaError("Samba 子目录包含非法字符", 400);
    }
  }

  return {
    host,
    port,
    shareName,
    service: `//${host}/${shareName}`,
    subPath: subSegments.length > 0 ? `/${subSegments.join("/")}` : "",
  };
}

export function resolveSambaConfig(
  input: SambaConfigInput | undefined,
  envDefaults: SambaEnvDefaults,
): ResolvedSambaConfig {
  // Strictly mutually exclusive: server-config requests ignore caller-supplied host/credentials.
  const useServer = Boolean(input?.useServerConfig) || (!input?.share?.trim() && envDefaults.share.length > 0);

  const rawShare = useServer ? envDefaults.share : (input?.share ?? "");
  const username = (useServer ? envDefaults.username : (input?.username ?? "")).trim();
  const password = useServer ? envDefaults.password : (input?.password ?? "");
  const domain = (useServer ? envDefaults.domain : (input?.domain ?? "")).trim();

  assertNoControlNewlines(username, "Samba 用户名");
  assertNoControlNewlines(password, "Samba 密码");
  assertNoControlNewlines(domain, "Samba 工作组/域");

  const parsedShare = parseSambaShare(rawShare, useServer ? (envDefaults.port ?? 445) : 445);

  const inputBasePath = input?.basePath?.trim() ?? "";
  let basePath: string;
  if (parsedShare.subPath) {
    basePath =
      !inputBasePath || inputBasePath === "/hmbb-playback"
        ? normalizeBasePath(parsedShare.subPath)
        : normalizeBasePath(`${parsedShare.subPath}/${inputBasePath}`);
  } else {
    basePath = normalizeBasePath(
      (inputBasePath || (useServer ? envDefaults.basePath : "/hmbb-playback")) || "/hmbb-playback",
    );
  }

  return {
    host: parsedShare.host,
    port: parsedShare.port,
    shareName: parsedShare.shareName,
    service: parsedShare.service,
    username,
    password,
    domain,
    basePath,
  };
}

function appendBounded(current: string, chunk: Buffer): string {
  if (Buffer.byteLength(current, "utf8") >= MAX_OUTPUT_BYTES) return current;
  return current + chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - Buffer.byteLength(current, "utf8"));
}

/**
 * Default `smbclient` subprocess runner. Uses a `0600` temp auth file (`-A`) so passwords never
 * appear in `argv`, handles `AbortSignal` with SIGTERM->SIGKILL, and cleans up temp files.
 */
export async function runSmbclient(options: SambaExecOptions): Promise<SambaExecResult> {
  const args: string[] = [
    options.service,
    "-p",
    String(options.port),
    "-t",
    String(Math.max(10, Math.ceil((options.timeoutMs ?? 30_000) / 1000))),
  ];

  let tempDir: string | undefined;
  if (options.username.length > 0) {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "hmbb-smb-"));
    try {
      chmodSync(tempDir, 0o700);
    } catch {
      // ignore
    }
    const authFile = path.join(tempDir, "cred");
    const lines = [`username = ${options.username}`, `password = ${options.password}`];
    if (options.domain.length > 0) lines.push(`domain = ${options.domain}`);
    writeFileSync(authFile, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    args.push("-A", authFile);
  } else {
    args.push("-N");
  }

  args.push("-c", options.command);

  try {
    return await new Promise<SambaExecResult>((resolve, reject) => {
      const child = spawn("smbclient", args, {
        stdio: [options.stdinStream ? "pipe" : "ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let wallTimer: NodeJS.Timeout | undefined;

      const cleanupTimers = (): void => {
        if (killTimer) clearTimeout(killTimer);
        if (wallTimer) clearTimeout(wallTimer);
        options.signal?.removeEventListener("abort", onAbort);
      };

      const terminateChild = (): void => {
        if (child.killed) return;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 2_000);
        killTimer.unref?.();
      };

      const onAbort = (): void => {
        terminateChild();
      };

      if (options.signal) {
        if (options.signal.aborted) {
          terminateChild();
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      if (options.timeoutMs && options.timeoutMs > 0) {
        wallTimer = setTimeout(() => {
          terminateChild();
        }, options.timeoutMs);
        wallTimer.unref?.();
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = appendBounded(stdout, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = appendBounded(stderr, chunk);
      });

      if (options.stdinStream && child.stdin) {
        child.stdin.on("error", () => {
          // Child may exit early on auth/path failure; handled by child 'close' event.
        });
        options.stdinStream.on("error", err => {
          terminateChild();
          if (!settled) {
            settled = true;
            cleanupTimers();
            reject(err);
          }
        });
        options.stdinStream.pipe(child.stdin);
      }

      child.on("error", err => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new SambaError("本地系统未安装 smbclient，无法使用 Samba 保存", 502));
          return;
        }
        reject(new SambaError(`启动 Samba 客户端失败：${err.message}`, 502));
      });

      child.on("close", code => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        resolve({ code, stdout, stderr });
      });
    });
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

function classifySambaFailure(result: SambaExecResult, fallbackMsg: string): SambaError {
  const combined = `${result.stdout}\n${result.stderr}`;
  if (/NT_STATUS_LOGON_FAILURE|NT_STATUS_WRONG_PASSWORD|NT_STATUS_NO_SUCH_USER/i.test(combined)) {
    return new SambaError("Samba 认证失败，请检查用户名和密码", 401);
  }
  if (/NT_STATUS_ACCESS_DENIED/i.test(combined)) {
    return new SambaError("Samba 权限不足，无法访问或写入该共享目录", 403);
  }
  if (/NT_STATUS_BAD_NETWORK_NAME|NT_STATUS_OBJECT_NAME_NOT_FOUND/i.test(combined)) {
    return new SambaError("Samba 共享名或目录不存在", 404);
  }
  if (/NT_STATUS_CONNECTION_REFUSED|NT_STATUS_HOST_UNREACHABLE|NT_STATUS_IO_TIMEOUT|timed out/i.test(combined)) {
    return new SambaError("无法连接 Samba 服务器，请检查地址和端口", 502);
  }
  return new SambaError(fallbackMsg, 502);
}

export async function testSambaConnection(
  config: ResolvedSambaConfig,
  runner: SambaRunner = runSmbclient,
  signal?: AbortSignal,
): Promise<void> {
  const res = await runner({
    service: config.service,
    port: config.port,
    username: config.username,
    password: config.password,
    domain: config.domain,
    command: "ls",
    timeoutMs: 15_000,
    signal,
  });

  if (res.code !== 0) {
    throw classifySambaFailure(res, "Samba 连接测试失败");
  }
}

function quoteSmbArg(value: string): string {
  if (UNSAFE_CMD_CHARS_RE.test(value)) {
    throw new SambaError("Samba 目录或文件名包含非法字符", 400);
  }
  return `"${value}"`;
}

async function ensureSambaDirectory(
  config: ResolvedSambaConfig,
  dirSegments: readonly string[],
  runner: SambaRunner,
  signal?: AbortSignal,
): Promise<string> {
  const safeSegments = dirSegments
    .filter(Boolean)
    .map(s => sanitizeSambaSegment(s, "hmbb-playback"));

  if (safeSegments.length === 0) return "";

  const cmds: string[] = [];
  for (const seg of safeSegments) {
    const q = quoteSmbArg(seg);
    cmds.push(`mkdir ${q}`);
    cmds.push(`cd ${q}`);
  }
  cmds.push("ls");

  const res = await runner({
    service: config.service,
    port: config.port,
    username: config.username,
    password: config.password,
    domain: config.domain,
    command: cmds.join("; "),
    timeoutMs: 20_000,
    signal,
  });

  // Note: smbclient returns non-zero only if the final `cd`/`ls` fails or auth fails;
  // `mkdir` returning NT_STATUS_OBJECT_NAME_COLLISION on an existing directory still lets `cd` & `ls` succeed.
  if (res.code !== 0) {
    throw classifySambaFailure(res, "创建或进入 Samba 目录失败");
  }
  return safeSegments.join("/");
}

export interface SambaUploadResult {
  remotePath: string;
  bytes: number;
}

export async function uploadFlvStreamToSamba(
  config: ResolvedSambaConfig,
  dirSegments: readonly string[],
  filename: string,
  flvStream: Readable,
  runner: SambaRunner = runSmbclient,
  signal?: AbortSignal,
  timeoutMs = 150 * 60_000,
): Promise<SambaUploadResult> {
  const safeFile = sanitizeSambaSegment(filename, `hmbb-${Date.now()}.flv`);
  const relDir = await ensureSambaDirectory(config, dirSegments, runner, signal);
  const tmpFile = `.hmbb-tmp-${randomBytes(8).toString("hex")}.flv`;

  const cdPrefix = relDir
    ? relDir
        .split("/")
        .map(s => `cd ${quoteSmbArg(s)}`)
        .join("; ") + "; "
    : "";

  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  flvStream.on("error", err => counter.destroy(err));
  flvStream.pipe(counter);

  const cleanupRemoteTemp = async (): Promise<void> => {
    try {
      await runner({
        service: config.service,
        port: config.port,
        username: config.username,
        password: config.password,
        domain: config.domain,
        command: `${cdPrefix}del ${quoteSmbArg(tmpFile)}`,
        timeoutMs: 5_000,
      });
    } catch {
      // best-effort cleanup
    }
  };

  let uploadRes: SambaExecResult;
  try {
    uploadRes = await runner({
      service: config.service,
      port: config.port,
      username: config.username,
      password: config.password,
      domain: config.domain,
      command: `${cdPrefix}put - ${quoteSmbArg(tmpFile)}`,
      stdinStream: counter,
      timeoutMs,
      signal,
    });
  } catch (err) {
    await cleanupRemoteTemp();
    throw err;
  }

  if (uploadRes.code !== 0 || signal?.aborted) {
    await cleanupRemoteTemp();
    if (signal?.aborted) {
      throw new SambaError("Samba 上传已取消", 499);
    }
    throw classifySambaFailure(uploadRes, "Samba 写入文件失败");
  }

  if (bytes === 0) {
    await cleanupRemoteTemp();
    return {
      remotePath: `/${[...dirSegments.filter(Boolean), safeFile].join("/")}`,
      bytes: 0,
    };
  }

  // Atomic commit: rename temporary file to final filename only after full upload succeeds.
  const renameRes = await runner({
    service: config.service,
    port: config.port,
    username: config.username,
    password: config.password,
    domain: config.domain,
    command: `${cdPrefix}rename ${quoteSmbArg(tmpFile)} ${quoteSmbArg(safeFile)} -f`,
    timeoutMs: 15_000,
    signal,
  });

  if (renameRes.code !== 0) {
    await cleanupRemoteTemp();
    throw classifySambaFailure(renameRes, "Samba 提交最终文件名失败");
  }

  const displaySegments = [...dirSegments.filter(Boolean), safeFile];
  return {
    remotePath: `/${displaySegments.join("/")}`,
    bytes,
  };
}
