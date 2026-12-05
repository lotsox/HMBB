import type { PlaybackEvent, PlaybackSegment } from "../types";

export type BabyStatusTone = "danger" | "warn" | "sleep" | "info";

export interface BabyStatusMeta {
  label: string;
  tone: BabyStatusTone;
  color: string;
  isAlert: boolean;
}

interface StatusRule {
  patterns: readonly string[];
  meta: BabyStatusMeta;
}

/**
 * Matches APK `MessageType.java` and `EventType.java` values stored in `record.db` (`video_event`).
 */
const STATUS_RULES: readonly StatusRule[] = [
  {
    patterns: ["mouth_norse_cover", "face_cover", "face_bolck", "facebolck", "face_block", "cover", "遮挡", "遮脸"],
    meta: { label: "口鼻/面部遮挡", tone: "danger", color: "#ef4444", isAlert: true },
  },
  {
    patterns: ["in_danger", "danger", "危险"],
    meta: { label: "危险区域", tone: "danger", color: "#ef4444", isAlert: true },
  },
  {
    patterns: ["out_of_fence", "fence", "围栏"],
    meta: { label: "离开安全围栏", tone: "danger", color: "#f97316", isAlert: true },
  },
  {
    patterns: ["baby_off_bed", "babyoffbed", "off_bed", "offbed", "离床"],
    meta: { label: "宝宝离床", tone: "danger", color: "#f97316", isAlert: true },
  },
  {
    patterns: ["fever", "高热", "发热", "高温"],
    meta: { label: "体温异常", tone: "danger", color: "#ef4444", isAlert: true },
  },
  {
    patterns: ["spitup", "spit_up", "吐奶"],
    meta: { label: "疑似吐奶", tone: "warn", color: "#f59e0b", isAlert: true },
  },
  {
    patterns: ["baby_crying", "crying", "cry", "哭"],
    meta: { label: "宝宝哭泣", tone: "warn", color: "#f59e0b", isAlert: true },
  },
  {
    patterns: ["quiltoff", "quilt_off", "踢被"],
    meta: { label: "疑似踢被", tone: "warn", color: "#eab308", isAlert: true },
  },
  {
    patterns: ["deep_sleep", "deepsleep", "深睡"],
    meta: { label: "深度睡眠", tone: "sleep", color: "#818cf8", isAlert: false },
  },
  {
    patterns: ["light_sleep", "lightsleep", "浅睡"],
    meta: { label: "浅度睡眠", tone: "sleep", color: "#6366f1", isAlert: false },
  },
  {
    patterns: ["sleep_tracking", "sleep", "睡眠"],
    meta: { label: "睡眠监测", tone: "sleep", color: "#818cf8", isAlert: false },
  },
  {
    patterns: ["babyawaken", "awaken", "awake", "醒"],
    meta: { label: "宝宝醒来", tone: "info", color: "#38bdf8", isAlert: false },
  },
  {
    patterns: ["baby_appears", "appear", "出现"],
    meta: { label: "宝宝出现", tone: "info", color: "#22d3ee", isAlert: false },
  },
];

export function resolveBabyStatus(ev: Pick<PlaybackEvent, "eventType" | "details">): BabyStatusMeta {
  const haystack = `${ev.eventType ?? ""} ${ev.details ?? ""}`.trim().toLowerCase();
  if (haystack.length > 0) {
    for (const rule of STATUS_RULES) {
      if (rule.patterns.some(p => haystack.includes(p))) {
        return rule.meta;
      }
    }
  }
  const fallback = ev.eventType?.trim() || ev.details?.trim() || "状态事件";
  return { label: fallback, tone: "info", color: "#38bdf8", isAlert: false };
}

/**
 * True when an event is active at `playheadSec`. Adds a small display lead/tail margin around
 * short point events so the viewer can see the status badge while watching.
 */
export function isEventActiveAt(ev: PlaybackEvent, playheadSec: number): boolean {
  const start = ev.timestamp - 2;
  const end = Math.max(ev.endTime, ev.timestamp + 10);
  return playheadSec >= start && playheadSec <= end;
}

/** True when any event overlaps a recorded segment `[seg.startTime, seg.endTime]`. */
export function segmentHasEvents(seg: PlaybackSegment, events: readonly PlaybackEvent[]): boolean {
  return events.some(ev => {
    const evEnd = Math.max(ev.endTime, ev.timestamp + 1);
    return evEnd >= seg.startTime && ev.timestamp <= seg.endTime;
  });
}
