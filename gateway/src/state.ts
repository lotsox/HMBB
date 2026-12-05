/**
 * Local disk persistence for `uniqueDevice` and active gateway sessions.
 *
 * Stored under `~/.hmbb-gateway/` (or `HMBB_STATE_DIR`) with `0700` directory / `0600` file
 * permissions so gateway restarts keep the same device UUID (preventing repeated 500616 SMS
 * prompts) and preserve active login sessions.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PersistedSessionRecord {
  sid: string;
  token: string;
  userId: string;
  phone: string;
  displayName: string;
  uniqueDevice: string;
  createdAt: number;
  lastSeenAt: number;
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HMBB_STATE_DIR?.trim();
  return override && override.length > 0 ? override : path.join(os.homedir(), ".hmbb-gateway");
}

function ensureStateDir(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(stateDir, 0o700);
  } catch {
    // ignore on platforms/filesystems that do not support POSIX chmod
  }
}

function writeAtomicSecretFile(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  ensureStateDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // ignore
  }
  renameSync(tmpPath, filePath);
}

export function loadOrCreateUniqueDevice(stateDir: string): string {
  const filePath = path.join(stateDir, "device.json");
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { uniqueDevice?: unknown };
      if (typeof parsed.uniqueDevice === "string" && parsed.uniqueDevice.trim().length > 0) {
        return parsed.uniqueDevice.trim();
      }
    } catch {
      // regenerate if corrupt
    }
  }
  const uniqueDevice = randomUUID();
  writeAtomicSecretFile(filePath, { uniqueDevice });
  return uniqueDevice;
}

export function loadPersistedSessions(stateDir: string): PersistedSessionRecord[] {
  const filePath = path.join(stateDir, "sessions.json");
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { sessions?: unknown };
    if (!Array.isArray(parsed.sessions)) return [];
    const out: PersistedSessionRecord[] = [];
    for (const item of parsed.sessions) {
      if (typeof item !== "object" || item === null) continue;
      const r = item as Record<string, unknown>;
      if (
        typeof r.sid === "string" &&
        r.sid.length > 0 &&
        typeof r.token === "string" &&
        r.token.length > 0 &&
        typeof r.userId === "string" &&
        r.userId.length > 0 &&
        typeof r.phone === "string" &&
        typeof r.displayName === "string" &&
        typeof r.uniqueDevice === "string" &&
        typeof r.createdAt === "number" &&
        typeof r.lastSeenAt === "number"
      ) {
        out.push({
          sid: r.sid,
          token: r.token,
          userId: r.userId,
          phone: r.phone,
          displayName: r.displayName,
          uniqueDevice: r.uniqueDevice,
          createdAt: r.createdAt,
          lastSeenAt: r.lastSeenAt,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function savePersistedSessions(
  stateDir: string,
  records: readonly PersistedSessionRecord[],
): void {
  const filePath = path.join(stateDir, "sessions.json");
  writeAtomicSecretFile(filePath, { sessions: records });
}
