import { LOCAL_VIDEO_SEARCH, searchSubjects } from "./editor-local-video-search.ts";
import type { TimelineCaption, TimelineClip } from "./editor-core.ts";

export type TextVideoMatchMode = "requirement" | "subtitles" | "lyrics";
export type TextVideoSegment = Readonly<{ id: string; text: string; startMs?: number; endMs?: number }>;
export type TimedMatchSegment = TextVideoSegment & { startMs: number; endMs: number };

export function isTimedMatchSegment(segment: TextVideoSegment): segment is TimedMatchSegment {
  return Number.isSafeInteger(segment.startMs) && Number.isSafeInteger(segment.endMs)
    && segment.startMs! >= 0 && segment.endMs! > segment.startMs!;
}

export function videoMatchSegments(input: {
  mode: TextVideoMatchMode;
  requirement: string;
  captions: readonly TimelineCaption[];
  lyrics: string;
  useCaptionTimesForLyrics: boolean;
}): TextVideoSegment[] {
  const useCaptions = input.mode === "subtitles" || (input.mode === "lyrics" && input.useCaptionTimesForLyrics);
  const segments = useCaptions
    ? input.captions.filter((caption) => caption.text.trim()).map(({ id, text, startMs, endMs }) => ({ id, text, startMs, endMs }))
    : (input.mode === "requirement" ? searchSubjects(input.requirement) : input.lyrics.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
      .map((text, index) => ({ id: "text-" + index, text }));
  if (!segments.length) throw new Error(useCaptions ? "请先导入或识别带时间码的字幕。" : "请填写要匹配的文字。");
  if (segments.length > LOCAL_VIDEO_SEARCH.maxTextSegments || segments.some((row) => row.text.length > LOCAL_VIDEO_SEARCH.maxRequirementChars)) {
    throw new Error("本地匹配每批最多 12 段文字，每段最多 160 字。");
  }
  if (useCaptions && !segments.every(isTimedMatchSegment)) throw new Error("当前字幕包含无效时间。请核对字幕时间轴。");
  return segments;
}

export function timedSplitFits(clip: TimelineClip, ranges: readonly { startMs: number; endMs: number }[],
  segments: readonly TimedMatchSegment[]): boolean {
  if (segments.length !== 2 || ranges.length !== 2 || clip.speedCurve.some((point) => point.rate !== 1)
    || clip.sourceOutMs - clip.sourceInMs !== clip.timelineEndMs - clip.timelineStartMs) return false;
  const offset = clip.timelineStartMs - clip.sourceInMs;
  return segments.every((segment, i) => isTimedMatchSegment(segment)
    && ranges[i].startMs >= clip.sourceInMs && ranges[i].endMs <= clip.sourceOutMs
    && segment.startMs >= ranges[i].startMs + offset && segment.endMs <= ranges[i].endMs + offset);
}
