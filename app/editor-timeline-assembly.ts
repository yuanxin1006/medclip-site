import { audioSelectionForSong, sameSongSelection, type SongSourceRange } from "./editor-song-range.ts";
import { applyClipSpeedCurve, hasReviewedLyricTiming, reorderTimelineClip, type EditorAssetRef, type EditorProject } from "./editor-core.ts";
import { appendOwnedVisualAsset } from "./editor-workflow.ts";
import { songTimelineDuration, remapSongCaptions, MAX_SONG_SPEED, APPROVED_MIN_VIDEO_SPEED } from "./editor-song-speed.ts";
import type { EditorAIPlanAction } from "./editor-ai-requirements.ts";

export type AssemblyBindings = Readonly<{
  videos: readonly EditorAssetRef[];
  song?: Readonly<{ id: string; durationMs: number; digest: string; range?: SongSourceRange; playbackRate?: number }>;
  coverage?: true;
  approvedReuseAssetIds?: readonly string[];
  speedTargetIds?: readonly string[];
}>;

export const LYRIC_TIMELINE_CLIP_LIMIT = 18;
export const ASSEMBLY_ACTIONS = ["INSERT_VIDEO_CLIP", "REORDER_CLIP", "SET_PRIMARY_SONG", "SET_CLIP_PLAYBACK_SPEED"] as const;

export function validateAssemblyBase(project: EditorProject, timing: boolean) {
  const main = project.tracks.filter((track) => track.type === "video");
  const track = main[0];
  const clips = [...(track?.clips ?? [])].sort((a, b) => a.timelineStartMs - b.timelineStartMs);
  if (main.length !== 1 || !track || track.locked || project.overlays?.length || project.secondaryAudioClips?.length
    || project.tracks.some((other) => other !== track && (other.clips.length || other.type === "broll" && other.locked))
    || clips.some((clip, i) => !Number.isSafeInteger(clip.timelineEndMs) || clip.timelineEndMs <= clip.timelineStartMs
      || clip.timelineStartMs !== (i ? clips[i - 1].timelineEndMs : 0))
    || (clips.length && (clips[clips.length - 1].timelineEndMs > project.durationMs
      || (clips[clips.length - 1].timelineEndMs !== project.durationMs && project.audioSelection.sourceDurationMs <= 0)))) {
    throw new Error("当前时间线含锁定、多轨、叠加内容或时间空隙，无法安全组装。");
  }
  if (project.captions.some((cue) => cue.videoClipId) || (project.captions.length > 0 && !timing)) {
    throw new Error("当前字幕有画面绑定或缺少已核对的歌词对齐关系，无法安全组装。");
  }
  return track;
}

export function applyTimelineAssembly(
  project: EditorProject,
  actions: readonly EditorAIPlanAction[],
  bindings: AssemblyBindings,
  ownedAssetIds: ReadonlySet<string>,
  timed: boolean,
): EditorProject {
  const track = validateAssemblyBase(project, timed || !!bindings.coverage);
  const ranged = actions.some((action) => action.sourceInMs !== undefined || action.sourceOutMs !== undefined);
  if (ranged && ((!timed && !bindings.coverage) || track.clips.length || actions.some((action) => action.type === "REORDER_CLIP"))) {
    throw new Error("歌词局部片段需要空视频轨和已核对的歌曲时间码。");
  }
  const seen = new Set<string>();
  const replayed = new Set<string>();
  let next = project;
  let inserts = 0, moves = 0, songSet = false;
  for (const action of actions) {
    const actionKey = action.type + ":" + action.targetId;
    if (seen.has(actionKey) || songSet) throw new Error("同一操作重复，或歌曲不是最后一步。");
    seen.add(actionKey);
    if (action.type === "INSERT_VIDEO_CLIP") {
      const asset = bindings.videos.find((video) => video.id === action.assetId);
      const known = next.assets.filter((item) => item.id === action.assetId);
      const sourceInMs = action.sourceInMs, sourceOutMs = action.sourceOutMs;
      const existing = next.tracks.flatMap((row) => row.clips).filter((clip) => clip.assetId === action.assetId);
      const overlapping = sourceInMs === undefined || sourceOutMs === undefined ? [] : existing.filter((clip) =>
        sourceInMs < clip.sourceOutMs && sourceOutMs > clip.sourceInMs);
      const approvedReplay = !!bindings.coverage && !!asset && bindings.approvedReuseAssetIds?.includes(asset.id)
        && !replayed.has(asset.id) && overlapping.length === 1 && sourceInMs !== undefined && sourceOutMs !== undefined
        && sourceInMs === overlapping[0].sourceInMs && sourceOutMs <= overlapping[0].sourceOutMs
        && next.tracks.find((row) => row.id === track.id)?.clips.at(-1)?.assetId !== asset.id;
      if (++inserts > (ranged ? LYRIC_TIMELINE_CLIP_LIMIT : 10) || moves || !asset || !ownedAssetIds.has(asset.id) || asset.kind !== "视频"
        || !Number.isSafeInteger(asset.durationMs) || asset.durationMs < 1 || asset.durationMs > 15_000
        || known.length > 1 || (known.length && (known[0].kind !== asset.kind || known[0].durationMs !== asset.durationMs))
        || (ranged ? sourceInMs === undefined || sourceOutMs === undefined || sourceOutMs - sourceInMs < 100
          || (overlapping.length > 0 && !approvedReplay)
          : existing.length > 0)) {
        throw new Error("插入素材不存在、重复、超出时长预算，或已发生变化。");
      }
      if (approvedReplay && asset) replayed.add(asset.id);
      next = appendOwnedVisualAsset(next, [known[0] ?? asset], asset.id, action.targetId,
        sourceInMs === undefined || sourceOutMs === undefined ? undefined : { sourceInMs, sourceOutMs });
    } else if (action.type === "SET_CLIP_PLAYBACK_SPEED") {
      const row = next.tracks.find((item) => item.id === track.id);
      const clip = row?.clips.at(-1), rate = action.playbackRate;
      if (!bindings.coverage || !bindings.speedTargetIds?.includes(action.targetId) || !clip || !row
        || clip.id !== action.targetId || action.assetId || !seen.has("INSERT_VIDEO_CLIP:" + clip.id)
        || rate === undefined || !Number.isFinite(rate) || rate < APPROVED_MIN_VIDEO_SPEED || rate >= 1) {
        throw new Error("普通镜头倍速超出已审核的合法范围。");
      }
      const adjusted = applyClipSpeedCurve(clip, [{id:"speed-start",at:0,rate},{id:"speed-end",at:1,rate}]);
      row.clips[row.clips.length - 1] = adjusted;
      next = { ...next, durationMs: Math.max(next.durationMs, adjusted.timelineEndMs) };
    } else if (action.type === "REORDER_CLIP") {
      const clips = next.tracks.find((row) => row.id === track.id)!.clips;
      const target = clips.find((clip) => clip.id === action.targetId);
      const reference = clips.find((clip) => clip.id === action.referenceId);
      if (++moves > 9 || action.assetId || action.placement !== "BEFORE" || !target || !reference || target === reference
        || ![target, reference].every((clip) => {
          const asset = bindings.videos.find((item) => item.id === clip.assetId);
          return clip.kind === "视频" && asset && ownedAssetIds.has(clip.assetId)
            && Number.isSafeInteger(clip.sourceInMs) && Number.isSafeInteger(clip.sourceOutMs)
            && clip.sourceInMs >= 0 && clip.sourceInMs < clip.sourceOutMs && clip.sourceOutMs <= asset.durationMs
            && Array.isArray(clip.speedCurve) && clip.speedCurve.length > 0
            && clip.speedCurve.every(({ at, rate }) => Number.isFinite(at) && at >= 0 && at <= 1
              && Number.isFinite(rate) && rate >= 0.25 && rate <= 4);
        })) throw new Error("排序目标的素材、源范围或速度不合法。");
      next = reorderTimelineClip(next, target.id, reference.id, "BEFORE");
    } else if (action.type === "SET_PRIMARY_SONG") {
      const song = bindings.song;
      const selection = song ? audioSelectionForSong(song.durationMs, song.range) : undefined;
      const rate = song?.playbackRate ?? 1;
      const duration = song ? songTimelineDuration(song.durationMs, rate) : 0;
      if ((action.playbackRate ?? 1) !== rate || !Number.isFinite(rate) || rate < 1 || rate > MAX_SONG_SPEED
        || (rate !== 1 && (!bindings.coverage || !song?.range
          || project.captions.some((cue) => !hasReviewedLyricTiming(cue, song.digest) || cue.endMs > song.durationMs)))) {
        throw new Error("歌曲调速许可或确认的歌词时间不满足执行条件。");
      }
      const emptySelection = project.audioSelection.sourceDurationMs === 0 || (!!bindings.coverage && project.primarySongAssetId === null
        && !!selection && sameSongSelection(project.audioSelection, selection));
      if (!song || !selection || action.targetId !== "audio-main" || action.assetId !== song.id || !ownedAssetIds.has(song.id)
        || track.clips.length || !emptySelection || project.primarySongAssetId
        || !project.tracks.some((row) => row.id === action.targetId && row.type === "audio")
        || !Number.isSafeInteger(song.durationMs) || song.durationMs < 50 || !/^[0-9a-f]{64}$/.test(song.digest)
        || next.tracks.find((row) => row.id === track.id)!.clips.at(-1)?.timelineEndMs !== duration) {
        throw new Error("无法完整加入歌曲，现有音轨或画面总时长存在冲突。");
      }
      next = { ...next, primarySongAssetId: song.id, primarySongDigest: song.digest, audioSelection: selection,
        ...(rate !== 1 ? { primarySongPlaybackRate: rate, durationMs: duration, captions: remapSongCaptions(project.captions, rate) } : {}) };
      songSet = true;
    } else throw new Error("此动作不属于本地时间线方案。");
  }
  const assembled = next.tracks.find((row) => row.id === track.id)!.clips;
  const matchedIds = new Set(bindings.videos.map(({ id }) => id));
  for (const clip of track.clips) {
    if (matchedIds.has(clip.assetId)) continue;
    const unchanged = assembled.find((item) => item.id === clip.id);
    if (!unchanged || unchanged.timelineStartMs !== clip.timelineStartMs || unchanged.timelineEndMs !== clip.timelineEndMs) {
      throw new Error("建议会移动其他已编辑片段，请先在审核中核对现有时间线。");
    }
  }
  if (!inserts || Boolean(bindings.song) !== songSet) throw new Error("时间线方案缺少插入动作或歌曲绑定。");
  return next;
}
