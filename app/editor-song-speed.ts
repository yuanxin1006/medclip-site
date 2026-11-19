
import type { TimelineCaption } from "./editor-core.ts";

export const MAX_SONG_SPEED = 1.05;
export const RECOMMENDED_MIN_VIDEO_SPEED = 0.8;
export const APPROVED_MIN_VIDEO_SPEED = 0.75;

export function songTimelineDuration(sourceDurationMs: number, rate = 1) {
  return Math.round(sourceDurationMs / rate);
}

export function remapSongCaptions(captions: readonly TimelineCaption[], rate: number) {
  return captions.map((cue) => {
    const startMs = Math.round(cue.startMs / rate);
    const endMs = Math.round(cue.endMs / rate);
    if (cue.videoClipId || endMs <= startMs) throw new Error("字幕的歌曲时间映射无效。");
    return { ...cue, startMs, endMs };
  });
}
