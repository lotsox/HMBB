import { ref } from "vue";
import { describeError, getMe, listDevices } from "./api";
import type { DeviceItem, SessionInfo } from "./types";

export type LoadState = "idle" | "loading" | "ready" | "error";

/** `undefined` = boot check in progress, `null` = anonymous. */
export const session = ref<SessionInfo | null | undefined>(undefined);

export const devices = ref<DeviceItem[]>([]);
export const devicesState = ref<LoadState>("idle");
export const devicesError = ref<string | null>(null);

let devicesRequest = 0;

/** Fetch the device list (deduplicated while a request is in flight). */
export async function loadDevices(force = false): Promise<DeviceItem[]> {
  if (!force && devicesState.value === "ready") return devices.value;
  if (!force && devicesState.value === "loading") return devices.value;

  const token = ++devicesRequest;
  devicesState.value = "loading";
  devicesError.value = null;
  try {
    const list = await listDevices();
    if (token !== devicesRequest) return devices.value;
    devices.value = list;
    devicesState.value = "ready";
    return list;
  } catch (err) {
    if (token === devicesRequest) {
      devicesState.value = "error";
      devicesError.value = describeError(err);
    }
    throw err;
  }
}

export function findDevice(deviceId: string): DeviceItem | undefined {
  return devices.value.find(d => d.deviceId === deviceId);
}

/** Ask the gateway who we are; never throws. */
export async function refreshSession(): Promise<SessionInfo | null> {
  try {
    const info = await getMe();
    session.value = info;
    return info;
  } catch {
    session.value = null;
    return null;
  }
}

/** Forget everything tied to the current session (client state only). */
export function clearSession(): void {
  session.value = null;
  devices.value = [];
  devicesState.value = "idle";
  devicesError.value = null;
}
