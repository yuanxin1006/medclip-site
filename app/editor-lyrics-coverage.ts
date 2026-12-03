import { lyricCoverage, fitsLyricWindow, type LyricClipSelection } from "./editor-lyric-windows.ts";
import type { MatchedVideo } from "./editor-semantic-reorder.ts";
import type { LyricActionTarget } from "./editor-lyric-actions.ts";
import { LYRIC_TIMELINE_CLIP_LIMIT } from "./editor-timeline-assembly.ts";
import { MAX_SONG_SPEED, RECOMMENDED_MIN_VIDEO_SPEED, APPROVED_MIN_VIDEO_SPEED } from "./editor-song-speed.ts";

export type LyricsCoverageRequest = Readonly<{
  selections: readonly LyricClipSelection[]; library: readonly MatchedVideo[]; targets: readonly LyricActionTarget[];
  mode: "timed" | "order"; fill: "off" | "continue" | "unused";
  excludedFillAssetIds?: readonly string[];
  approvedReuseAssetIds?: readonly string[];
  speedFill?: SpeedFillMode;
  allowSlowerVideo?: boolean;
  allowTailSpeedAdjustment?: boolean;
  allowSongSpeed?: boolean;
  songTimingReviewed?: boolean;
}>;
export type CoverageClip = Readonly<{
  video: MatchedVideo; startMs: number; endMs: number; sourceInMs: number; sourceOutMs: number;
  semantic?: LyricClipSelection;
  reused?: true;
  playbackRate?: number;
}>;

export function validReviewedSourceRange(row: LyricClipSelection) {
  return row.rangeReviewed && !!row.target.actionConcept && row.hit.subject === row.target.actionConcept
    && (row.hit.source === "LOCAL_CLIP" || row.hit.source === "LIVE_UPSTREAM")
    && [row.sourceInMs, row.sourceOutMs, row.windowInMs, row.windowOutMs, row.hit.sourceTimeMs].every(Number.isSafeInteger)
    && row.windowInMs >= (row.video.sourceStartMs ?? 0) && row.windowOutMs <= row.video.durationMs && row.sourceInMs >= row.windowInMs && row.sourceOutMs <= row.windowOutMs
    && row.sourceOutMs - row.sourceInMs >= 100 && row.sourceInMs <= row.hit.sourceTimeMs && row.hit.sourceTimeMs < row.sourceOutMs;
}

const MIN_FILL_MS = 300;

export function buildLyricsCoverage(request: LyricsCoverageRequest, durationMs: number) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 100 || !request.library.length || request.library.length > 10) throw new Error("缺少有效歌曲选区或可用的本地视频。");
  const preferred = new Set(request.selections.map(({ video }) => video.assetId));
  const excludedFillDigests = new Set(request.library.filter(({ assetId }) => request.excludedFillAssetIds?.includes(assetId)).map(({ digest }) => digest));
  const library = [...new Map(request.library.filter((video) => /^[0-9a-f]{64}$/.test(video.digest)
    && Number.isSafeInteger(video.durationMs) && video.durationMs > 0 && video.durationMs <= 15000
    && Number.isSafeInteger(video.sourceStartMs ?? 0) && (video.sourceStartMs ?? 0) >= 0 && (video.sourceStartMs ?? 0) < video.durationMs)
    .map((video) => [video.digest, request.library.find((item) => item.digest === video.digest && preferred.has(item.assetId)) ?? video])).values()];
  const reserved: CoverageClip[] = [];
  const usedCues = new Set<string>();
  for (const row of request.selections) {
    const video = library.find((item) => item.assetId === row.video.assetId && item.digest === row.video.digest);
    if (!video || !validReviewedSourceRange(row) || (request.mode === "timed" && !fitsLyricWindow(row))) {
      throw new Error("有已选镜头的证据或源范围无效，请重新核对。");
    }
    const identity = request.mode === "timed" ? row.target.lyricSegmentId : row.target.id;
    if (usedCues.has(identity)) throw new Error("此歌词时间或动作已选用一个语义镜头。");
    usedCues.add(identity);
    const startMs = request.mode === "timed" ? row.target.songStartMs! : (reserved.at(-1)?.endMs ?? 0);
    const endMs = startMs + row.sourceOutMs - row.sourceInMs;
    if (startMs < 0 || endMs > durationMs || reserved.some((clip) =>
      (clip.startMs < endMs && clip.endMs > startMs) || (clip.video.digest === video.digest
        && clip.sourceInMs < row.sourceOutMs && clip.sourceOutMs > row.sourceInMs))) {
      throw new Error("已选语义镜头超出歌曲选区，或源范围、成片时间发生重叠。");
    }
    reserved.push({ video, startMs, endMs, sourceInMs: row.sourceInMs, sourceOutMs: row.sourceOutMs, semantic: row });
  }
  const approvedReuse = new Set(request.approvedReuseAssetIds);
  const reused = new Set<string>();
  const clips = [...reserved].sort((a, b) => a.startMs - b.startMs);
  if (request.fill !== "off") {
    const originalGaps = lyricCoverage(clips.map((clip, i) => ({ ...clip, id: String(i) })), durationMs);
    for (const gap of originalGaps) {
      let cursor = gap.startMs;
      while (gap.endMs - cursor >= MIN_FILL_MS && clips.length < LYRIC_TIMELINE_CLIP_LIMIT) {
        const prior = clips.find((clip) => clip.endMs === cursor);
        const free = library.flatMap((video, index) => {
          if (excludedFillDigests.has(video.digest)) return [];
          const taken = clips.filter((clip) => clip.video.digest === video.digest).sort((a, b) => a.sourceInMs - b.sourceInMs);
          const ranges = lyricCoverage(taken.map((clip, i) => ({ startMs: clip.sourceInMs, endMs: clip.sourceOutMs, id: String(i) })), video.durationMs);
          return ranges.map(range => ({...range,startMs:Math.max(range.startMs,video.sourceStartMs ?? 0)})).filter((range) => range.endMs - range.startMs >= MIN_FILL_MS).map((range) => ({
            video, index, range, unused: taken.length === 0,
            continues: prior?.video.digest === video.digest && prior.sourceOutMs === range.startMs,
            reserved: reserved.some((clip) => clip.video.digest === video.digest),
          }));
        }).sort((a, b) => request.fill === "continue"
          ? Number(b.continues) - Number(a.continues) || Number(a.reserved) - Number(b.reserved) || a.index - b.index || a.range.startMs - b.range.startMs
          : Number(b.unused) - Number(a.unused) || a.index - b.index || a.range.startMs - b.range.startMs);
        const first = free[0];
        if (!first) {
          const replay = clips.find((clip) => !clip.semantic && !clip.reused && clip.endMs <= cursor
            && approvedReuse.has(clip.video.assetId) && !excludedFillDigests.has(clip.video.digest)
            && !reused.has(clip.video.digest) && clip.video.digest !== prior?.video.digest);
          if (!replay) break;
          const take = Math.min(gap.endMs - cursor, replay.sourceOutMs - replay.sourceInMs);
          clips.push({ video: replay.video, startMs: cursor, endMs: cursor + take, sourceInMs: replay.sourceInMs,
            sourceOutMs: replay.sourceInMs + take, reused: true });
          reused.add(replay.video.digest);
          cursor += take;
          continue;
        }
        const left = gap.endMs - cursor;
        const length = Math.min(left, first.range.endMs - first.range.startMs);
        const remainder = left - length;
        const take = remainder > 0 && remainder < MIN_FILL_MS && length - (MIN_FILL_MS - remainder) >= MIN_FILL_MS
          && free.some((other) => other !== first)
          ? length - (MIN_FILL_MS - remainder) : length;
        clips.push({ video: first.video, startMs: cursor, endMs: cursor + take, sourceInMs: first.range.startMs, sourceOutMs: first.range.startMs + take });
        cursor += take;
      }
    }
  }
  clips.sort((a, b) => a.startMs - b.startMs);
  const remainingUnusedMs = library.filter(({ digest }) => !excludedFillDigests.has(digest)).reduce((total, video) =>
    total + lyricCoverage(clips.filter((clip) => clip.video.digest === video.digest && !clip.reused).map((clip, i) =>
      ({ id: String(i), startMs: clip.sourceInMs, endMs: clip.sourceOutMs })), video.durationMs)
      .reduce((sum, range) => sum + Math.max(0, range.endMs - Math.max(range.startMs,video.sourceStartMs ?? 0)), 0), 0);
  return { clips, remainingUnusedMs, gaps: lyricCoverage(clips.map((clip, i) => ({ ...clip, id: String(i) })), durationMs), durationMs,
    unmatched: request.targets.filter((row) => !request.selections.some((item) => item.target.id === row.id)) };
}

export type SpeedFillMode = "off" | "video" | "song" | "combined";

const MAX_TAIL_ADJUSTMENT_MS = 300;
const MIN_TAIL_PLAYBACK_RATE = 0.78;

function extendOrdinaryClips(plan: ReturnType<typeof buildLyricsCoverage>, minRate: number, gaps = plan.gaps) {
  const clips: CoverageClip[] = [...plan.clips];
  for (const gap of gaps) {
    const run: number[] = [];
    let end = gap.startMs;
    for (let index = clips.length - 1; index >= 0; index--) {
      const clip = clips[index];
      if (clip.endMs > end) continue;
      if (clip.endMs !== end || clip.semantic) break;
      run.unshift(index);
      end = clip.startMs;
    }
    const lengths = run.map((index) => clips[index].endMs - clips[index].startMs);
    const capacities = run.map((index, i) => {
      const clip = clips[index];
      return Math.max(0, Math.floor((clip.sourceOutMs - clip.sourceInMs) / minRate) - lengths[i]);
    });
    let left = Math.min(gap.endMs - gap.startMs, capacities.reduce((sum, item) => sum + item, 0));
    const weights = lengths.map((length, i) => length * (0.9 + (i % 4) * 0.07));
    let cursor = end;
    run.forEach((index, i) => {
      const clip = clips[index];
      const capacityAfter = capacities.slice(i + 1).reduce((sum, item) => sum + item, 0);
      const weightLeft = weights.slice(i).reduce((sum, item) => sum + item, 0);
      const extension = Math.min(capacities[i], Math.max(left - capacityAfter, Math.round(left * weights[i] / weightLeft)));
      const duration = lengths[i] + extension;
      const rate = (clip.sourceOutMs - clip.sourceInMs) / duration;
      clips[index] = { ...clip, startMs: cursor, endMs: cursor + duration, ...(extension ? { playbackRate: rate } : {}) };
      cursor += duration;
      left -= extension;
    });
  }
  return { ...plan, clips, gaps: lyricCoverage(clips.map((clip, i) => ({ ...clip, id: String(i) })), plan.durationMs) };
}

export function planLyricsSpeeds(request: LyricsCoverageRequest, sourceDurationMs: number) {
  const base = buildLyricsCoverage(request, sourceDurationMs);
  const originalVideoMs = base.clips.reduce((sum, clip) => sum + clip.endMs - clip.startMs, 0);
  const mode = request.speedFill ?? "off";
  const minRate = request.allowSlowerVideo ? APPROVED_MIN_VIDEO_SPEED : RECOMMENDED_MIN_VIDEO_SPEED;
  const wrap = (plan: typeof base, songRate = 1, speedBlocker?: string) =>
    ({ ...plan, speedMode: mode, originalVideoMs, originalSongMs: sourceDurationMs, songRate, speedBlocker,
      tailAdjustment: undefined as { available: boolean; applied: boolean; gapMs: number; minimumRate: number; reason?: string } | undefined });
  if (mode === "off") return wrap(base);
  if (mode === "video") {
    const recommended = extendOrdinaryClips(base, minRate);
    const tail = recommended.gaps.at(-1);
    if (!tail || tail.endMs !== sourceDurationMs || tail.endMs - tail.startMs > MAX_TAIL_ADJUSTMENT_MS || request.allowSlowerVideo) {
      return wrap(recommended);
    }
    const refined = extendOrdinaryClips(recommended, MIN_TAIL_PLAYBACK_RATE, [tail]);
    const available = recommended.gaps.length === 1 && refined.gaps.length === 0;
    const applied = available && !!request.allowTailSpeedAdjustment;
    return { ...wrap(applied ? refined : recommended), tailAdjustment: {
      available, applied, gapMs: tail.endMs - tail.startMs, minimumRate: MIN_TAIL_PLAYBACK_RATE,
      ...(!available ? { reason: recommended.gaps.length > 1 ? "还存在其他未覆盖区间。"
        : "尾部连续普通镜头在 0.78× 以上的延长余量不足。" } : {}),
    }};
  }
  if (!request.allowSongSpeed) return wrap(base, 1, "需要明确允许歌曲调速。");
  if (request.mode === "timed" && request.selections.length) {
    return wrap(base, 1, "此方案含已锁定的演唱区间和医学镜头。请选择仅调整普通视频镜头，或撤销该镜头选择后重新审核。");
  }
  if (!base.gaps.length) return wrap(base, 1, "当前画面已覆盖歌曲，无需调整歌曲速度。");
  const shortest = Math.ceil(sourceDurationMs / MAX_SONG_SPEED);
  if (mode === "song") {
    const contiguous = base.gaps.length === 1 && base.gaps[0].endMs === sourceDurationMs ? base.gaps[0].startMs : 0;
    if (contiguous >= shortest) return wrap(buildLyricsCoverage(request, contiguous), sourceDurationMs / contiguous);
    return wrap(buildLyricsCoverage(request, shortest), sourceDurationMs / shortest);
  }
  let candidate = wrap(base);
  for (const rate of [1.01, 1.02, 1.03, 1.04, MAX_SONG_SPEED]) {
    const duration = Math.ceil(sourceDurationMs / rate);
    candidate = wrap(extendOrdinaryClips(buildLyricsCoverage(request, duration), minRate), sourceDurationMs / duration);
    if (!candidate.gaps.length) return candidate;
  }
  return candidate;
}
