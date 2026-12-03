import { rankVideoSubject } from "./editor-local-video-search.ts";
import type { IndexedVideo } from "./editor-multi-video-match.ts";
import type { LyricActionTarget } from "./editor-lyric-actions.ts";
import type { MatchedVideoHit } from "./editor-semantic-reorder.ts";

export type LyricWindow = MatchedVideoHit & Readonly<{
  id: string; windowInMs: number; windowOutMs: number;
  boundary: "visual-change" | "sample-neighborhood";
  extraFrameIds: readonly string[];
}>;
export type LyricClipSelection = LyricWindow & Readonly<{
  target: LyricActionTarget;
  sourceInMs: number; sourceOutMs: number;
  rangeReviewed: true;
}>;

export function rankLyricWindows(target: LyricActionTarget, indexed: readonly IndexedVideo[], ownerUserId?: string) {
  if (!target.actionConcept) return [];
  const subject = target.actionConcept;
  const windows = indexed.flatMap(({ video, result, observation }) => {
    if (result.request.assetId !== video.assetId || result.request.sourceAssetDigest !== video.digest
      || result.request.durationMs !== video.durationMs || result.frames.some((frame) => frame.assetId !== video.assetId)) return [];
    const { boundaryEvidence } = result;
    const cuts = boundaryEvidence.assetId === video.assetId && boundaryEvidence.assetRevision === video.digest
      && ["sampled", "coverage-incomplete"].includes(boundaryEvidence.coverage.status)
      ? boundaryEvidence.boundaries.filter((row) => row.status === "inferred"
        && row.classification !== "black-level-transition-candidate") : [];
    const hits = rankVideoSubject(subject, { ...result, observation, ownerUserId, compareAssets: true, minHitSpacingMs: 150, classifierSource: "LOCAL_CLIP" });
    const perAsset: LyricWindow[] = [];
    for (const hit of hits) {
      const at = hit.sourceTimeMs;
      // Conservative sides of the independently detected change range, kept separate from sample times.
      if (cuts.some((row) => row.range.startMs <= at && at < row.range.endMs)) continue;
      const left = Math.max(-1, ...cuts.filter((row) => row.range.endMs <= at).map((row) => row.range.endMs));
      const right = Math.min(video.durationMs + 1, ...cuts.filter((row) => row.range.startMs > at).map((row) => row.range.startMs));
      const windowInMs = Math.max(video.sourceStartMs ?? 0, left >= 0 ? left : Math.max(0, at - 1500));
      const windowOutMs = right <= video.durationMs ? right : Math.min(video.durationMs, at + 1500);
      if (windowOutMs - windowInMs < 100 || perAsset.some((item) =>
        item.windowInMs <= at && at < item.windowOutMs)) continue;
      perAsset.push({ id: video.assetId + ":" + hit.frameId, video, hit, windowInMs, windowOutMs,
        boundary: left >= 0 || right <= video.durationMs ? "visual-change" : "sample-neighborhood",
        extraFrameIds: hits.filter((item) => item.frameId !== hit.frameId && item.sourceTimeMs >= windowInMs && item.sourceTimeMs < windowOutMs)
          .map((item) => item.frameId) });
    }
    return perAsset;
  });
  return windows.sort((a, b) => Number(b.hit.source === "LIVE_UPSTREAM") - Number(a.hit.source === "LIVE_UPSTREAM")
    || (b.hit.cosineSimilarity ?? b.hit.score) - (a.hit.cosineSimilarity ?? a.hit.score)).slice(0, 4);
}

export function fitsLyricWindow(selection: LyricClipSelection) {
  const { target, sourceInMs, sourceOutMs, windowInMs, windowOutMs, hit, video } = selection;
  return !!target.cue && !!target.actionConcept && target.actionConcept === hit.subject
    && target.songStartMs === target.cue.startMs && target.songEndMs === target.cue.endMs
    && hit.source !== "OFFLINE_FIXTURE" && hit.source !== "USER_CONFIRMED"
    && selection.rangeReviewed && [sourceInMs, sourceOutMs, windowInMs, windowOutMs, hit.sourceTimeMs].every(Number.isSafeInteger)
    && windowInMs >= 0 && windowOutMs <= video.durationMs && sourceInMs >= windowInMs && sourceOutMs <= windowOutMs
    && sourceInMs <= hit.sourceTimeMs && hit.sourceTimeMs < sourceOutMs
    && sourceOutMs - sourceInMs === target.cue.endMs - target.cue.startMs && sourceOutMs - sourceInMs >= 100;
}

export function lyricCoverage(cues: readonly { startMs: number; endMs: number; id: string }[], durationMs: number) {
  let end = 0;
  const gaps: { startMs: number; endMs: number }[] = [];
  for (const cue of [...cues].sort((a, b) => a.startMs - b.startMs)) {
    if (cue.startMs > end) gaps.push({ startMs: end, endMs: cue.startMs });
    end = Math.max(end, cue.endMs);
  }
  if (end < durationMs) gaps.push({ startMs: end, endMs: durationMs });
  return gaps;
}
