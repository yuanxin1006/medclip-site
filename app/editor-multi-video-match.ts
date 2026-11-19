import { LOCAL_VIDEO_SEARCH, rankVideoSubject, searchSubjects, type LocalVideoSearchResult } from "./editor-local-video-search.ts";
import type { TimelineCaption } from "./editor-core.ts";
import type { MatchedVideo, MatchedVideoHit } from "./editor-semantic-reorder.ts";
import type { FrameVisionEvidence } from "./editor/FrameVisionPanel.tsx";

export function orderedVisualSubjects(requirement: string, captions: readonly TimelineCaption[]) {
  const text = requirement.trim().replace(/[。！.!]+$/, "");
  if (!text || text.length > LOCAL_VIDEO_SEARCH.maxRequirementChars || /或者|二选一|顺序不限|先后不限|删除|移除|丢掉/.test(text)) {
    throw new Error("请明确写出画面的先后顺序。自动排序保留现有素材。");
  }
  if (/^(?:请)?(?:按照|按|依照)(?:字幕|歌词)(?:内容)?(?:的)?(?:时间|先后)?顺序(?:排列|排序|编排)(?:视频|素材|画面)?$/.test(text)) {
    const cues = [...captions].filter((cue) => cue.text.trim()).sort((a, b) => a.startMs - b.startMs);
    if (cues.length < 2 || cues.length > LOCAL_VIDEO_SEARCH.maxTextSegments
      || cues.some((cue, i) => cue.endMs <= cue.startMs || (i > 0 && cue.startMs < cues[i - 1].endMs))) {
      throw new Error("请提供两段以上时间明确且不重叠的字幕／歌词。");
    }
    return cues.map((cue) => cue.text);
  }
  const relative = text.match(/^(?:请)?把(.+?)(?:放在|放到|排在)(.+?)(前面|后面|之前|之后)$/);
  if (relative) {
    const [, first, second, position] = relative;
    const values = position === "前面" || position === "之前" ? [first, second] : [second, first];
    const subjects = values.map((value) => searchSubjects(value));
    if (subjects.some((entry) => entry.length !== 1) || subjects[0][0] === subjects[1][0]) throw new Error("相对顺序的两个目标需要清楚且不同。");
    return subjects.flat();
  }
  const clauses = text.split(/[，,]\s*(?:然后|再(?:展示|放|显示|呈现|接上)?|接着|最后(?:展示|放|显示|呈现)?|随后|后(?:展示|放|显示|呈现)?)\s*/);
  if (clauses.length > 1) {
    const ordered = clauses.map((clause) => searchSubjects(clause.replace(/^(?:请)?先\s*(?:展示|放|显示|呈现)?/, "")));
    if (ordered.some((part) => part.length !== 1) || ordered.length > 10 || new Set(ordered.flat()).size !== ordered.length) {
      throw new Error("请写出 2–10 个不同且顺序明确的目标。");
    }
    return ordered.flat();
  }
  return searchSubjects(text);
}

export type IndexedVideo = Readonly<{ video: MatchedVideo; result: LocalVideoSearchResult; observation?: FrameVisionEvidence }>;
export type MultiVideoRow = Readonly<{ subject: string; choices: readonly MatchedVideoHit[]; status: "matched" | "ambiguous" | "unmatched" }>;

export function rankAcrossVideos(subjects: readonly string[], indexed: readonly IndexedVideo[], ownerUserId?: string): MultiVideoRow[] {
  return subjects.map((subject) => {
    const choices = indexed.flatMap(({ video, result, observation }) => {
      if (result.request.assetId !== video.assetId || result.request.sourceAssetDigest !== video.digest
        || result.request.durationMs !== video.durationMs || result.frames.some((frame) => frame.assetId !== video.assetId)) return [];
      const [hit] = rankVideoSubject(subject, { ...result, ownerUserId, observation, classifierSource: "LOCAL_CLIP", compareAssets: true });
      return hit ? [{ video, hit }] : [];
    }).sort((a, b) => Number(b.hit.source === "LIVE_UPSTREAM") - Number(a.hit.source === "LIVE_UPSTREAM") || (b.hit.cosineSimilarity ?? b.hit.score) - (a.hit.cosineSimilarity ?? a.hit.score));
    const [first, second] = choices;
    const ambiguous = first && second && (first.video.digest === second.video.digest
      || (first.hit.source === second.hit.source && (first.hit.source === "LIVE_UPSTREAM"
        ? first.hit.score - second.hit.score < 0.14
        : (first.hit.cosineSimilarity ?? 0) - (second.hit.cosineSimilarity ?? 0) < 0.018)));
    return { subject, choices, status: first ? ambiguous ? "ambiguous" : "matched" : "unmatched" };
  });
}
