import type { PlaybackSegment } from "../types";

export const MIN_SAVE_CLIP_SEC = 10;
export const MAX_SAVE_CLIP_SEC = 7200;

export interface BatchChunkTask {
  id: string;
  segmentStart: number;
  startTime: number;
  durationSec: number;
}

export interface BatchPlanResult {
  tasks: BatchChunkTask[];
  skippedShortSegments: PlaybackSegment[];
}

/**
 * Splits selected segments into contiguous `[startTime, durationSec]` tasks, each within
 * `[10, chunkSec]` seconds and strictly inside the segment bounds.
 *
 * When a segment's tail remainder would be `< 10` seconds, the preceding chunk is shortened by
 * `10 - rem` so the final chunk is exactly `10` seconds with zero gap or overshoot.
 */
export function buildBatchChunkPlan(
  segments: readonly PlaybackSegment[],
  chunkSec: number,
): BatchPlanResult {
  const safeChunk = Math.min(MAX_SAVE_CLIP_SEC, Math.max(MIN_SAVE_CLIP_SEC, Math.floor(chunkSec)));
  const tasks: BatchChunkTask[] = [];
  const skippedShortSegments: PlaybackSegment[] = [];

  const sorted = [...segments].sort((a, b) => a.startTime - b.startTime);
  for (const seg of sorted) {
    const total = Math.floor(seg.endTime - seg.startTime);
    if (total < MIN_SAVE_CLIP_SEC) {
      skippedShortSegments.push(seg);
      continue;
    }

    if (total <= safeChunk) {
      tasks.push({
        id: `${seg.startTime}:${total}`,
        segmentStart: seg.startTime,
        startTime: seg.startTime,
        durationSec: total,
      });
      continue;
    }

    let cursor = seg.startTime;
    const end = seg.startTime + total;
    while (cursor < end) {
      const remaining = end - cursor;
      if (remaining <= safeChunk) {
        tasks.push({
          id: `${cursor}:${remaining}`,
          segmentStart: seg.startTime,
          startTime: cursor,
          durationSec: remaining,
        });
        break;
      }
      const nextRemaining = remaining - safeChunk;
      const step = nextRemaining < MIN_SAVE_CLIP_SEC ? remaining - MIN_SAVE_CLIP_SEC : safeChunk;
      tasks.push({
        id: `${cursor}:${step}`,
        segmentStart: seg.startTime,
        startTime: cursor,
        durationSec: step,
      });
      cursor += step;
    }
  }

  return { tasks, skippedShortSegments };
}
