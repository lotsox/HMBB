/**
 * Camera control commands for the baby2 / baby3 / baby4 devices (Tencent XP2P IoT).
 *
 * Verified against the decompiled app (`StreamUtils.kt`, `Cmd.kt`, `CameraRotateDirectionUtils`
 * = `com.simshine.baselib.util.h`, and the baby2 settings activities):
 *
 *   StreamUtils.getCmd(channel, sendMsg, phone)        -> `action=user_define&channel=${channel}&cmd=${sendMsg},${phone}`
 *   StreamUtils.getStream(channel, quality, deviceId)  -> `ipc.flv?action=live&channel=${channel}&quality=${quality}&user_args=${deviceId}`
 *
 * All baby2/3/4 call sites use channel 0; the main live view uses quality `super/2k`, which
 * `Stream.java` slash-strips to `super2k` right before `getStream(...)` (hence the slash-free
 * {@link QualityLevel} values).
 *
 * Real send path (`Cmd.java:240`, `StreamUtils.getCmd`): before `getCmd(...)` the app passes
 * `sendMsg` through `EncryptUtils.encrypt(sendMsg, deviceId)` (native, `libImageDecrypt.so`), so
 * the `cmd=` value on the wire is `encrypt(sendMsg, deviceId) + "," + phone`. This module wraps
 * that device-keyed layer; {@link buildCommandMessage} still exposes the plaintext `sendMsg`.
 */
import { encryptDeviceCommand } from "./crypto.js";

export type PtzDirection = "UP" | "DOWN" | "LEFT" | "RIGHT";
/** `super3k` is the baby3 live quality (`TencentIOT.SUPER_3K`, slash-stripped). */
export type QualityLevel = "super2k" | "super3k" | "super4k" | "high" | "standard";

export type CameraCommand =
  /** `UYTKZ,${direction},${phone}` -- h.java appends `,phone` for Tencent-type devices (30/33/37). */
  | { type: "ptz"; direction: PtzDirection }
  /** `PTZ_TRACK,${mode}` -- 0=off, 1=person tracking, 2=baby tracking. */
  | { type: "ptz_track"; mode: 0 | 1 | 2 }
  /** `FORCE_RGB,0` (force color) / `FORCE_RGB,1` (force IR / night vision). */
  | { type: "night_vision"; forceIr: boolean }
  /** `CRY_DETECT_SENSE,${level}` -- 0=low, 1=mid, 2=high. */
  | { type: "cry_sensitivity"; level: 0 | 1 | 2 }
  /** `SLEEP_TRACKING,1|0`. */
  | { type: "sleep_tracking"; enabled: boolean }
  /** `UISPC,3,<0|1>` (horizontal) / `UISPC,4,<0|1>` (vertical) -- 1 = flipped. */
  | { type: "flip"; axis: "horizontal" | "vertical"; enabled: boolean }
  /** `DISABLE_LOGO_DISP,<0|1>` -- 1 = watermark hidden. */
  | { type: "watermark"; disabled: boolean }
  /** `SET_LED,<1|0>` -- 1 = LED on. */
  | { type: "led"; enabled: boolean }
  /** `tencentP2P_set_speed,<1|2|4>` on channel 1 (playback stream speed). */
  | { type: "playback_speed"; speed: 1 | 2 | 4 };

/** Default channel used by every baby2/3/4 live control call site. */
export const DEFAULT_CHANNEL = 0;

/** Playback channel used by `Baby2PlayBackActivity` (`playFile` and `tencentP2P_set_speed`). */
export const PLAYBACK_CHANNEL = 1;

/** Returns the XP2P channel for a given command (`1` for playback speed, `0` for all live controls). */
export function commandChannel(cmd: CameraCommand): number {
  return cmd.type === "playback_speed" ? PLAYBACK_CHANNEL : DEFAULT_CHANNEL;
}

/** Default quality of the main live view (`TencentIOT.SUPER_2K`, slash-stripped). */
export const DEFAULT_QUALITY: QualityLevel = "super2k";

/**
 * Builds the raw `sendMsg` string for baby2/3/4 (the plaintext that goes into `cmd=...`).
 *
 * - ptz:            `UYTKZ,${direction},${phone}`
 *                   h.java (CameraRotateDirectionUtils) emits the direction verbatim and appends
 *                   `,${phone}` for Tencent-type devices (5/9/30/31/32/33/34/37 -> baby2/3/4 are
 *                   30/33/37). Its flip-dependent inversion / single-letter `L`/`R` branch only
 *                   applies to legacy non-Tencent device types and is intentionally not modelled.
 * - ptz_track:      `PTZ_TRACK,${mode}`
 * - night_vision:   `FORCE_RGB,${forceIr ? 1 : 0}`
 * - cry_sensitivity:`CRY_DETECT_SENSE,${level}`
 * - sleep_tracking: `SLEEP_TRACKING,${enabled ? 1 : 0}`
 * - flip:           `UISPC,${axis === "horizontal" ? 3 : 4},${enabled ? 1 : 0}`
 * - watermark:      `DISABLE_LOGO_DISP,${disabled ? 1 : 0}`
 * - led:            `SET_LED,${enabled ? 1 : 0}`
 */
export function buildCommandMessage(cmd: CameraCommand, phone: string): string {
  switch (cmd.type) {
    case "ptz":
      return `UYTKZ,${cmd.direction},${phone}`;
    case "ptz_track":
      return `PTZ_TRACK,${cmd.mode}`;
    case "night_vision":
      return `FORCE_RGB,${cmd.forceIr ? 1 : 0}`;
    case "cry_sensitivity":
      return `CRY_DETECT_SENSE,${cmd.level}`;
    case "sleep_tracking":
      return `SLEEP_TRACKING,${cmd.enabled ? 1 : 0}`;
    case "flip":
      return `UISPC,${cmd.axis === "horizontal" ? 3 : 4},${cmd.enabled ? 1 : 0}`;
    case "watermark":
      return `DISABLE_LOGO_DISP,${cmd.disabled ? 1 : 0}`;
    case "led":
      return `SET_LED,${cmd.enabled ? 1 : 0}`;
    case "playback_speed":
      return `tencentP2P_set_speed,${cmd.speed}`;
    default: {
      // Exhaustiveness guard: `cmd` is `never` here, so this fails to compile if a new
      // CameraCommand variant is added without a case above.
      const exhaustive: never = cmd;
      throw new Error(`buildCommandMessage: unknown command type ${String((exhaustive as CameraCommand).type)}`);
    }
  }
}

/**
 * Matches the real send path literally (`Cmd.java:240` ->
 * `StreamUtils.getCmd(channel, EncryptUtils.a(sendMsg, deviceId, true), phone)`):
 *
 * `action=user_define&channel=${channel}&cmd=${encrypt(sendMsg, deviceId)},${phone}`
 *
 * `sendMsg` is {@link buildCommandMessage}(cmd, phone); `encrypt` is the native device-keyed
 * `EncryptUtils.encrypt` reproduced by {@link encryptDeviceCommand}. `channel` defaults to
 * {@link DEFAULT_CHANNEL} = 0; the Kotlin original returns the UTF-8 bytes of this string --
 * encode with `Buffer.from(payload, "utf8")` before sending.
 *
 * `,${phone}` is ALWAYS appended, exactly like `StreamUtils.getCmd` does. Consequently a `ptz`
 * command -- whose sendMsg already ends with `,${phone}` (see h.java) -- deliberately leaves the
 * phone once inside the encrypted body and once as the plaintext suffix. No de-duplication is
 * performed on purpose; the behaviour is pinned by tests.
 */
export function buildXp2pCmdPayload(
  cmd: CameraCommand,
  phone: string,
  deviceId: string,
  channel: number = commandChannel(cmd),
): string {
  const sendMsg = buildCommandMessage(cmd, phone);
  const encrypted = encryptDeviceCommand(sendMsg, deviceId);
  return `action=user_define&channel=${channel}&cmd=${encrypted},${phone}`;
}

/**
 * Matches `StreamUtils.getStream(channel, quality, deviceId)`:
 * `ipc.flv?action=live&channel=${channel}&quality=${quality}&user_args=${deviceId}`
 * (`quality` defaults to {@link DEFAULT_QUALITY}, `channel` to {@link DEFAULT_CHANNEL}).
 * The app prefixes this with the XP2P URL prefix (`Stream.getUrlPrefix()`), which is not part of
 * this helper.
 */
export function buildXp2pLiveUrl(
  deviceId: string,
  quality: QualityLevel = DEFAULT_QUALITY,
  channel: number = DEFAULT_CHANNEL,
): string {
  return `ipc.flv?action=live&channel=${channel}&quality=${quality}&user_args=${deviceId}`;
}

/**
 * Matches `StreamUtils.getPlayback(channel, startTimeSec, endTimeParam, null)` as invoked by
 * `Baby2PlayBackActivity.F2` (`channel = 1`, `end_time = 2`):
 * `ipc.flv?action=playback&channel=1&start_time=${startTimeSec}&end_time=2`.
 */
export function buildXp2pPlaybackUrl(
  startTimeSec: number,
  endTimeParam = 2,
  channel: number = PLAYBACK_CHANNEL,
): string {
  return `ipc.flv?action=playback&channel=${channel}&start_time=${Math.floor(startTimeSec)}&end_time=${endTimeParam}`;
}
