import { cloneProject, hasReviewedLyricTiming, usableSubtitleTiming, reorderTimelineClip, type EditorProject } from "./editor-core.ts";
import { parseAIEditingPlan, validateExecutableActions, type EditorAIPlanAction } from "./editor-ai-requirements.ts";
import { createEditorProjectFingerprint, parsePlanEvidence } from "./editor-plan-evidence.ts";
import type { EditorProposalBundle } from "./editor-proposal-orchestrator.ts";
import { LYRIC_TIMELINE_CLIP_LIMIT, applyTimelineAssembly, validateAssemblyBase, type AssemblyBindings } from "./editor-timeline-assembly.ts";
import { planLyricsSpeeds, type LyricsCoverageRequest } from "./editor-lyrics-coverage.ts";
import { songTimelineDuration } from "./editor-song-speed.ts";
import { audioSelectionForSong, sameSongSelection, type SongSourceRange } from "./editor-song-range.ts";
import { fitsLyricWindow, lyricCoverage, type LyricClipSelection } from "./editor-lyric-windows.ts";
import type { SearchHit } from "./editor-local-video-search.ts";

export type MatchedVideo = Readonly<{
  assetId: string; name: string; sourceUrl: string; digest: string; durationMs: number; sourceStartMs?: number;
}>;
export type MatchedVideoHit = Readonly<{ video: MatchedVideo; hit: SearchHit }>;

export type SongTiming = Readonly<{ assetId: string; cueId: string; clipId?: string }>;
export type SongBinding = Readonly<{
  audioId: string; sourceUrl: string; name: string; durationMs: number; digest?: string; timing: readonly SongTiming[]; range?: SongSourceRange; revision?: string; partial?: true; playbackRate?: number;
}>;
export function assertSongReorderTiming(project: EditorProject, song: Pick<SongBinding, "durationMs" | "timing" | "digest" | "range" | "partial" | "playbackRate">) {
  const durationMs = songTimelineDuration(song.durationMs, song.playbackRate);
  if ((project.primarySongPlaybackRate ?? 1) !== (song.playbackRate ?? 1)) throw new Error("主歌曲倍速与方案不一致。");
  if ((song.range && !sameSongSelection(project.audioSelection, audioSelectionForSong(song.durationMs, song.range)))
    || !Number.isSafeInteger(song.durationMs) || Math.abs(project.durationMs - durationMs) > 1
    || Math.abs(project.audioSelection.selectedDurationMs - song.durationMs) > 1) {
    throw new Error("歌曲 " + song.durationMs + " ms 与当前成片 " + project.durationMs + " ms 或音频选区时长不一致。请先调整视频长度。");
  }
  if ((!song.partial && project.captions.length !== song.timing.length) || new Set(song.timing.map(({ cueId }) => cueId)).size !== song.timing.length
    || (song.partial && project.captions.some((cue) => cue.startMs < 0 || cue.endMs > durationMs || cue.endMs <= cue.startMs))) {
    throw new Error("歌词时间证据已变化，或还有未匹配的歌词。");
  }
  const videoTracks = project.tracks.filter((track) => track.type === "video" && track.clips.length);
  const clips = videoTracks[0]?.clips ?? [];
  const ordered = [...clips].sort((a, b) => a.timelineStartMs - b.timelineStartMs);
  if (videoTracks.length !== 1 || !ordered.length || ordered[0].timelineStartMs !== 0
    || Math.abs(ordered[ordered.length - 1].timelineEndMs - durationMs) > 1
    || ordered.some((clip, i) => i > 0 && clip.timelineStartMs !== ordered[i - 1].timelineEndMs)) {
    throw new Error("视频轨未完整覆盖歌曲。请核对素材长度和空隙。");
  }
  let previousEnd = -1;
  for (const { assetId, cueId, clipId } of song.timing) {
    const cue = project.captions.find((item) => item.id === cueId);
    const match = project.tracks.filter((track) => track.type === "video").flatMap((track) => track.clips)
      .filter((clip) => clip.assetId === assetId && (!clipId || clip.id === clipId));
    if (!cue || !(song.partial ? usableSubtitleTiming(cue, song.digest) : hasReviewedLyricTiming(cue, song.digest)) || cue.startMs < previousEnd
      || cue.endMs <= cue.startMs || cue.endMs > durationMs) {
      throw new Error("歌曲计划需要独立 SRT 或已核对且不重叠的原歌曲歌词时间码。");
    }
    previousEnd = cue.endMs;
    if (match.length !== 1 || cue.startMs < match[0].timelineStartMs || cue.endMs > match[0].timelineEndMs
      || (clipId && (cue.startMs !== match[0].timelineStartMs || cue.endMs !== match[0].timelineEndMs))) {
      throw new Error("歌词「" + cue.text + "」的原时间 " + cue.startMs + "–" + cue.endMs +
        " ms 与推荐画面时长冲突。可更换素材，或先手工调整合法的视频范围与倍速，再重新匹配。");
    }
  }
}

export type SemanticReorderEvidence = Readonly<{
  matches: readonly MatchedVideoHit[]; before: readonly string[]; after: readonly string[]; ownerUserId?: string; song?: SongBinding;
  assembly?: Readonly<{
    bindings: AssemblyBindings;
    startsEmpty: boolean;
    fromLibrary: boolean;
    lyricClips?: readonly LyricClipSelection[];
    coveragePlan?: ReturnType<typeof planLyricsSpeeds> & { mode: LyricsCoverageRequest["mode"] };
    preview: readonly Readonly<{ name: string; assetId: string; startMs: number; endMs: number; sourceDurationMs: number; alreadyOnTrack: boolean }>[];
  }>;
}>;

export function previewSemanticReorder(project: EditorProject, action: EditorAIPlanAction, preserveSong = false): EditorProject {
  if (action.type !== "REORDER_CLIP" || action.assetId || action.placement !== "BEFORE" || !action.referenceId) {
    throw new Error("排序建议只支持将同轨视频片段移到另一个视频片段之前。");
  }
  const track = project.tracks.find((item) => item.type === "video" && item.clips.some((clip) => clip.id === action.targetId));
  if (!track || track.locked) throw new Error("当前视频轨道受到保护或已锁定，无法重排。");
  const clips = [...track.clips].sort((a, b) => a.timelineStartMs - b.timelineStartMs);
  const a = clips.findIndex((clip) => clip.id === action.targetId), b = clips.findIndex((clip) => clip.id === action.referenceId);
  if (a < 0 || b < 0 || a === b || clips.some((clip, i) => i > 0 && clip.timelineStartMs !== clips[i - 1].timelineEndMs)) {
    throw new Error("排序需要同一条无重叠、无空隙的视频轨道。");
  }
  for (const clip of [clips[a], clips[b]]) {
    const asset = project.assets.find((item) => item.id === clip.assetId);
    if (clip.kind !== "视频" || !asset || asset.kind !== "视频"
      || !Number.isSafeInteger(clip.sourceInMs) || !Number.isSafeInteger(clip.sourceOutMs)
      || clip.sourceInMs < 0 || clip.sourceOutMs > asset.durationMs || clip.sourceInMs >= clip.sourceOutMs) {
      throw new Error("视频片段的源范围无效，无法排序。");
    }
    if (!preserveSong && (clip.sourceInMs !== 0 || clip.sourceOutMs !== asset.durationMs)) {
      throw new Error("当前候选包含局部片段，整段排序仅支持完整视频。");
    }
  }
  const start = clips[Math.min(a, b)].timelineStartMs, end = clips[Math.max(a, b)].timelineEndMs;
  const moved = new Set(clips.slice(Math.min(a, b), Math.max(a, b) + 1).map((clip) => clip.id));
  const overlaps = (lo: number, hi: number) => lo < end && hi > start;
  if (project.captions.some((cue) => (!preserveSong && overlaps(cue.startMs, cue.endMs)) || (cue.videoClipId && moved.has(cue.videoClipId)))) {
    throw new Error("重排会改变现有字幕与画面的对应关系，请先核对字幕时间绑定。");
  }
  if (project.audioSelection.mode !== "full" || project.secondaryAudioClips?.length
    || project.tracks.some((other) => other.id !== track.id && other.clips.some((clip) => overlaps(clip.timelineStartMs, clip.timelineEndMs)))
    || project.overlays?.length) {
    throw new Error("当前音频选区、其他轨道或叠加内容存在时间绑定，无法安全重排。");
  }
  const next = reorderTimelineClip(project, action.targetId, action.referenceId, action.placement);
  if (next.durationMs !== project.durationMs) throw new Error("重排会改变成片时长，已阻止。");
  return next;
}


type SemanticTimelineInput = {
  project: EditorProject; matches: readonly MatchedVideoHit[]; requirement: string;
  ownerUserId?: string; protectedProject: boolean; externalAudio: boolean; song?: SongBinding;
};
type SemanticTimelinePlan = { status: "NO_OP"; order: readonly string[] } | { status: "READY"; proposal: EditorProposalBundle };

export function planSemanticReorder(input: SemanticTimelineInput): { status: "NO_OP"; order: readonly string[] } | { status: "READY"; proposal: EditorProposalBundle } {
  const { project, matches } = input;
  if (!matches.length || matches.length > 10 || new Set(matches.map(({ video }) => video.assetId)).size !== matches.length
    || new Set(matches.map(({ video }) => video.digest)).size !== matches.length) {
    throw new Error("方案需要 1–10 个内容不同的已匹配视频。");
  }
  const track = project.tracks.find((item) => item.type === "video" && item.clips.some((clip) => clip.assetId === matches[0].video.assetId));
  const ordered = [...(track?.clips ?? [])].sort((a, b) => a.timelineStartMs - b.timelineStartMs);
  const selected = matches.map(({ video, hit }) => {
    const clips = project.tracks.flatMap((item) => item.clips).filter((clip) => clip.assetId === video.assetId);
    if (clips.length !== 1 || !ordered.includes(clips[0]) || hit.sourceTimeMs < clips[0].sourceInMs || hit.sourceTimeMs >= clips[0].sourceOutMs
      || video.durationMs !== project.assets.find((asset) => asset.id === video.assetId)?.durationMs) {
      throw new Error("请将匹配视频各加入同一视频轨道一次，并保留候选取样时刻所在的画面。");
    }
    return clips[0];
  });
  const before = ordered.map((clip) => clip.name);
  const position = (id: string) => ordered.findIndex((clip) => clip.id === id);
  if (selected.every((clip, i) => i === 0 || position(selected[i - 1].id) < position(clip.id))) {
    if (input.song) assertSongReorderTiming(project, input.song);
    return { status: "NO_OP", order: before };
  }
  if (input.protectedProject) throw new Error("当前工程存在保护约束，自动排序不会移动受保护内容。");
  if (input.externalAudio && !input.song) throw new Error("当前工程有独立音频或混音，自动排序可能破坏音画对应关系。");
  let next = project;
  const actions: EditorAIPlanAction[] = [];
  for (let i = selected.length - 2; i >= 0; i--) {
    const left = selected[i], right = selected[i + 1];
    const current = [...next.tracks.find((item) => item.id === track?.id)!.clips].sort((a, b) => a.timelineStartMs - b.timelineStartMs);
    if (current.findIndex((item) => item.id === left.id) < current.findIndex((item) => item.id === right.id)) continue;
    const action: EditorAIPlanAction = { type: "REORDER_CLIP", targetId: left.id, referenceId: right.id, placement: "BEFORE", assetId: "",
      reason: input.song ? "按歌词顺序移动现有视频片段，保留已核定的源范围。" : "按文字目标顺序移动完整视频。" };
    next = previewSemanticReorder(next, action, !!input.song);
    actions.push(action);
  }
  const selectedIds = new Set(selected.map(({ id }) => id));
  const final = next.tracks.find((row) => row.id === track!.id)!.clips;
  if (ordered.some((clip) => !selectedIds.has(clip.id)
    && final.find((item) => item.id === clip.id)?.timelineStartMs !== clip.timelineStartMs)) {
    throw new Error("建议会移动其他已编辑片段，请先在审核中核对现有时间线。");
  }
  if (input.song) assertSongReorderTiming(next, input.song);
  return buildSemanticProposal(input, next, actions, before, track!.id);
}

export function planSemanticTimeline(input: SemanticTimelineInput & { attachSong: boolean; fromLibrary?: boolean }): SemanticTimelinePlan {
  const { project, matches, song, attachSong } = input;
  if (!matches.length || matches.length > 10 || new Set(matches.map(({ video }) => video.assetId)).size !== matches.length
    || new Set(matches.map(({ video }) => video.digest)).size !== matches.length) {
    throw new Error("方案需要 1–10 个内容不同的已匹配视频。");
  }
  const hasClip = (assetId: string) => project.tracks.some((row) => row.clips.some((clip) => clip.assetId === assetId));
  if (matches.every(({ video }) => hasClip(video.assetId))) {
    if (attachSong) throw new Error("当前工程已有保留的画面音频，请先确认音轨的使用方式。");
    return planSemanticReorder(input);
  }
  if (input.protectedProject) throw new Error("当前工程有保护约束，自动入轨可能改变受保护内容。");
  if ((input.externalAudio && !song) || project.audioSelection.mode !== "full"
    || (project.audioSelection.sourceDurationMs > 0 && !song) || (attachSong && !song)) {
    throw new Error("已有独立音轨、混音或音频选区，无法安全自动入轨。");
  }
  const track = validateAssemblyBase(project, !!song?.timing.length);
  const oldIds = new Set(track.clips.map((clip) => clip.assetId));
  if (attachSong && (!song?.digest || !/^[0-9a-f]{64}$/.test(song.digest))) throw new Error("无法核实歌曲内容，请重新选择本地音频。");
  if (attachSong && track.clips.length) throw new Error("当前视频原声已在使用，需先人工处理音轨冲突。");
  const bindings: AssemblyBindings = {
    videos: matches.map(({ video }) => ({ id: video.assetId, name: video.name, kind: "视频", durationMs: video.durationMs })),
    ...(attachSong && song?.digest ? { song: { id: song.audioId, durationMs: song.durationMs, digest: song.digest } } : {}),
  };
  const owned = new Set([...bindings.videos.map(({ id }) => id), ...(song ? [song.audioId] : [])]);
  const actions: EditorAIPlanAction[] = [];
  for (const { video, hit } of matches) {
    const clips = track.clips.filter((clip) => clip.assetId === video.assetId);
    const available = project.assets.find((asset) => asset.id === video.assetId);
    if (!/^[0-9a-f]{64}$/i.test(video.digest) || !hit.frameId || !Number.isSafeInteger(hit.sourceTimeMs)
      || hit.sourceTimeMs < 0 || hit.sourceTimeMs >= video.durationMs || (available && available.durationMs !== video.durationMs)
      || clips.length > 1 || (clips[0] && (hit.sourceTimeMs < clips[0].sourceInMs || hit.sourceTimeMs >= clips[0].sourceOutMs))) {
      throw new Error("候选画面与可信素材或现有源范围不一致。");
    }
    if (!clips.length) actions.push({ type: "INSERT_VIDEO_CLIP", targetId: crypto.randomUUID(), assetId: video.assetId,
      reason: "将完整匹配素材加入主视频轨，保留原始速度。" });
  }
  let next = applyTimelineAssembly(project, actions, { videos: bindings.videos }, owned, !!song?.timing.length);
  for (let i = matches.length - 2; i >= 0; i--) {
    const clips = next.tracks.find((row) => row.id === track.id)!.clips;
    const left = clips.findIndex((clip) => clip.assetId === matches[i].video.assetId);
    const right = clips.findIndex((clip) => clip.assetId === matches[i + 1].video.assetId);
    if (left < right) continue;
    actions.push({ type: "REORDER_CLIP", targetId: clips[left].id, referenceId: clips[right].id, placement: "BEFORE", assetId: "",
      reason: "按文字目标顺序调整片段，保留原有源范围、速度和画面设置。" });
    next = reorderTimelineClip(next, clips[left].id, clips[right].id, "BEFORE");
  }
  if (attachSong && song) {
    if (next.tracks.find((row) => row.id === track.id)!.clips.at(-1)?.timelineEndMs !== song.durationMs) {
      throw new Error("匹配画面合计 " + next.tracks.find((row) => row.id === track.id)!.clips.at(-1)?.timelineEndMs
        + " ms，歌曲 " + song.durationMs + " ms。请更换候选或素材，歌曲不会被截断、变速或循环。");
    }
    actions.push({ type: "SET_PRIMARY_SONG", targetId: "audio-main", assetId: song.audioId, reason: "将完整歌曲加入独立主音轨。" });
  }
  next = applyTimelineAssembly(project, actions, bindings, owned, !!song?.timing.length);
  if (song) assertSongReorderTiming(next, song);
  const preview = next.tracks.find((row) => row.id === track.id)!.clips.map((clip) => ({
    name: clip.name, assetId: clip.assetId, startMs: clip.timelineStartMs, endMs: clip.timelineEndMs,
    sourceDurationMs: next.assets.find((asset) => asset.id === clip.assetId)?.durationMs ?? clip.sourceOutMs,
    alreadyOnTrack: oldIds.has(clip.assetId),
  }));
  return buildSemanticProposal(input, next, actions, track.clips.map((clip) => clip.name), track.id,
    { bindings, startsEmpty: !track.clips.length, fromLibrary: !!input.fromLibrary, preview });
}

export function planLyricTimeline(input: Omit<SemanticTimelineInput, "matches" | "song"> & {
  selections: readonly LyricClipSelection[]; song: SongBinding; attachSong: boolean; fromLibrary: boolean;
}): SemanticTimelinePlan {
  const { project, selections, song } = input;
  if (input.protectedProject) throw new Error("当前工程有保护约束。");
  const track = validateAssemblyBase(project, true);
  if (track.clips.length || project.audioSelection.mode !== "full") throw new Error("局部歌词同步方案需要空视频轨和完整歌曲。");
  const selected = [...selections].sort((a, b) => (a.target.songStartMs ?? 0) - (b.target.songStartMs ?? 0));
  if (selected.length > LYRIC_TIMELINE_CLIP_LIMIT) throw new Error("一次最多可审核 " + LYRIC_TIMELINE_CLIP_LIMIT + " 个歌词镜头。");
  if (!selected.length || selected.length !== project.captions.length
    || new Set(selected.map((row) => row.target.lyricSegmentId)).size !== selected.length
    || lyricCoverage(project.captions, song.durationMs).length) {
    throw new Error("有未匹配歌词或未覆盖的歌曲区间。请补充可审核的画面，保留原时间码。");
  }
  const videoAssets = new Map<string, AssemblyBindings["videos"][number]>();
  const sourceIds = new Map<string, string>();
  const timing: SongTiming[] = [];
  const actions = selected.map((row): EditorAIPlanAction => {
    const { video, target } = row;
    const cue = project.captions.find((item) => item.id === target.lyricSegmentId);
    const seen = sourceIds.get(video.digest);
    if (!fitsLyricWindow(row) || !/^[0-9a-f]{64}$/.test(video.digest) || !cue || !hasReviewedLyricTiming(cue, song.digest)
      || cue.text.trim() !== target.lyricText || cue.startMs !== target.songStartMs || cue.endMs !== target.songEndMs
      || (seen && seen !== video.assetId)) throw new Error("歌词时间、画面窗口或素材内容证据已变化。");
    sourceIds.set(video.digest, video.assetId);
    videoAssets.set(video.assetId, { id: video.assetId, name: video.name, kind: "视频", durationMs: video.durationMs });
    const clipId = crypto.randomUUID();
    timing.push({ assetId: video.assetId, cueId: cue.id, clipId });
    return { type: "INSERT_VIDEO_CLIP", targetId: clipId, assetId: video.assetId,
      sourceInMs: row.sourceInMs, sourceOutMs: row.sourceOutMs, reason: "插入已核对的" + row.target.actionConcept + "局部画面。" };
  });
  const bindings: AssemblyBindings = { videos: [...videoAssets.values()],
    ...(input.attachSong && song.digest ? { song: { id: song.audioId, digest: song.digest, durationMs: song.durationMs } } : {}) };
  if (input.attachSong) actions.push({ type: "SET_PRIMARY_SONG", targetId: "audio-main", assetId: song.audioId, reason: "保持歌曲原始音轨。" });
  const next = applyTimelineAssembly(project, actions, bindings, new Set([...videoAssets.keys(), song.audioId]), true);
  assertSongReorderTiming(next, { ...song, timing });
  const preview = next.tracks.find((row) => row.id === track.id)!.clips.map((clip) => ({
    name: clip.name, assetId: clip.assetId, startMs: clip.timelineStartMs, endMs: clip.timelineEndMs,
    sourceDurationMs: videoAssets.get(clip.assetId)!.durationMs, alreadyOnTrack: false,
  }));
  return buildSemanticProposal({ ...input, matches: selected, song: { ...song, timing } }, next, actions, [], track.id,
    { bindings, startsEmpty: true, fromLibrary: input.fromLibrary, preview, lyricClips: selected });
}

export function planLyricsCoverageTimeline(input: Omit<SemanticTimelineInput, "matches" | "song"> & {
  request: LyricsCoverageRequest; song: SongBinding; attachSong: boolean; fromLibrary: boolean;
}): SemanticTimelinePlan {
  const { project, song, request } = input;
  if (input.protectedProject || !input.externalAudio) throw new Error("当前有保护内容或没有选择独立歌曲模式。请核对音频和保护约束。");
  const track = validateAssemblyBase(project, true);
  const selection = audioSelectionForSong(song.durationMs, song.range);
  if (track.clips.length || (!input.attachSong && !sameSongSelection(project.audioSelection, selection))) {
    throw new Error("此方案需要空主视频轨以及已核对的原歌曲选区。已有剪辑保持不变。");
  }
  const planned = planLyricsSpeeds(request, song.durationMs);
  if (planned.speedBlocker) throw new Error(planned.speedBlocker);
  if (planned.songRate !== 1 && (!input.attachSong || !request.allowSongSpeed || (project.captions.length > 0 && !request.songTimingReviewed))) {
    throw new Error("歌曲调速需要新建独立主音轨，并先核对现有歌词时间。");
  }
  if (planned.gaps.length) throw new Error("现有素材尚无法填满所选歌曲区间。请补充画面、检查锁定镜头，或缩短歌曲选区。");
  if (planned.clips.length > LYRIC_TIMELINE_CLIP_LIMIT) throw new Error("本次镜头数量超过审核上限，请缩短选区。");
  const timing: SongTiming[] = [];
  const videos = new Map<string, AssemblyBindings["videos"][number]>();
  const speedTargetIds: string[] = [];
  const actions: EditorAIPlanAction[] = planned.clips.flatMap((row): EditorAIPlanAction[] => {
    const clipId = crypto.randomUUID();
    const semantic = row.semantic;
    if (semantic && request.mode === "timed") {
      const cue = project.captions.find((item) => item.id === semantic.target.lyricSegmentId);
      if (!cue || !usableSubtitleTiming(cue, song.digest) || cue.text.trim() !== semantic.target.lyricText
        || cue.startMs !== row.startMs || cue.endMs !== row.endMs) throw new Error("有一个已选镜头与当前确认的歌词区间不一致。");
      timing.push({ clipId, assetId: row.video.assetId, cueId: cue.id });
    }
    videos.set(row.video.assetId, { id: row.video.assetId, name: row.video.name, kind: "视频", durationMs: row.video.durationMs });
    const insert: EditorAIPlanAction = { type: "INSERT_VIDEO_CLIP", targetId: clipId, assetId: row.video.assetId, sourceInMs: row.sourceInMs, sourceOutMs: row.sourceOutMs,
      reason: semantic ? "语义镜头 · " + semantic.target.actionConcept : row.reused ? "普通补足镜头 · 已明确允许复用一次。" : "普通补足镜头 · 按真实可用的源范围连续播放。" };
    if (!row.playbackRate) return [insert];
    speedTargetIds.push(clipId);
    return [insert, { type: "SET_CLIP_PLAYBACK_SPEED", targetId: clipId, assetId: "", playbackRate: row.playbackRate,
      reason: "已审核的普通补足镜头慢放。" }];
  });
  const bindings: AssemblyBindings = { videos: [...videos.values()], coverage: true,
    approvedReuseAssetIds: planned.clips.filter((clip) => clip.reused).map((clip) => clip.video.assetId),
    ...(speedTargetIds.length ? { speedTargetIds } : {}),
    ...(input.attachSong && song.digest ? { song: { id: song.audioId, digest: song.digest, durationMs: song.durationMs, range: song.range,
      ...(planned.songRate !== 1 ? { playbackRate: planned.songRate } : {}) } } : {}) };
  if (input.attachSong) {
    if (!bindings.song) throw new Error("未能核实歌曲文件身份。");
    actions.push({ type: "SET_PRIMARY_SONG", targetId: "audio-main", assetId: song.audioId, reason: planned.songRate === 1 ? "保持原歌曲选区、速度和音高。" : "已授权的主歌曲保调调速。",
      ...(planned.songRate !== 1 ? { playbackRate: planned.songRate } : {}) });
  }
  const next = applyTimelineAssembly(project, actions, bindings, new Set([...videos.keys(), song.audioId]), !!timing.length);
  if (actions.length > 20) throw new Error("倍速与入轨操作超过本次审核容量，请减少镜头或缩短选区。");
  const reviewedSong: SongBinding = { ...song, timing, partial: true, ...(planned.songRate !== 1 ? { playbackRate: planned.songRate } : {}) };
  assertSongReorderTiming(next, reviewedSong);
  const preview = planned.clips.map((row) => ({ name: row.video.name, assetId: row.video.assetId, startMs: row.startMs, endMs: row.endMs,
    sourceDurationMs: row.video.durationMs, alreadyOnTrack: false }));
  return buildSemanticProposal({ ...input, matches: planned.clips.flatMap((row) => row.semantic ? [row.semantic] : []), song: reviewedSong },
    next, actions, [], track.id, { bindings, startsEmpty: true, fromLibrary: input.fromLibrary,
      preview, coveragePlan: { ...planned, mode: request.mode } });
}

function buildSemanticProposal(input: SemanticTimelineInput, next: EditorProject, actions: EditorAIPlanAction[],
  before: readonly string[], trackId: string, assembly?: NonNullable<SemanticReorderEvidence["assembly"]>): SemanticTimelinePlan {
  const { project, matches } = input;
  const summary = input.requirement.trim().slice(0, 240);
  const canonicalPlan = parseAIEditingPlan({ summary, actions, unsupported: [], warnings: [] });
  validateExecutableActions(canonicalPlan, { project, ownedAssetIds: new Set(project.assets.map((asset) => asset.id)),
    audioSourceDurationMs: project.audioSelection.sourceDurationMs,
    ...(assembly ? { timelineAssembly: assembly.bindings, assemblyUsesTimedCaptions: !!input.song?.timing.length,
      ownedAssetIds: new Set([...project.assets.map(({ id }) => id), ...assembly.bindings.videos.map(({ id }) => id),
        ...(assembly.bindings.song ? [assembly.bindings.song.id] : [])]) } : {}) });
  const proposalId = crypto.randomUUID();
  const intervals = actions.map((action, i) => {
    const clip = (assembly ? next : project).tracks.find((row) => row.id === trackId)?.clips.find((item) => item.id === action.targetId);
    return { id: "semantic-order-" + i, timelineStartMs: clip?.timelineStartMs ?? 0,
      timelineEndMs: clip?.timelineEndMs ?? next.durationMs, text: summary, concepts: [] };
  });
  const intervalActionMap: EditorProposalBundle["compiledPlan"]["intervalActionMap"] = actions.map((action, i) => ({
    intervalId: intervals[i].id, narrativePlanIndex: i, status: "COMPILED", targetClipId: action.targetId,
    actionIndex: i, actionType: action.type as NonNullable<EditorProposalBundle["compiledPlan"]["intervalActionMap"][number]["actionType"]>,
    ...(action.assetId ? { selectedAssetId: action.assetId } : {}), supportingSegmentIds: matches.map(({ hit }) => hit.frameId), narrativeReasonCodes: [],
  }));
  const fingerprint = createEditorProjectFingerprint(project);
  const entries = actions.map((action, i) => {
    const entryId = "e-" + proposalId + "-" + i;
    const interval = intervals[i];
    const clip = next.tracks.find((row) => row.id === trackId)?.clips.find((item) => item.id === action.targetId);
    return { id: entryId, proposalEntryId: entryId, intervalId: interval.id,
      interval: { startMs: interval.timelineStartMs, endMs: interval.timelineEndMs, caption: summary, concepts: [] },
      selectedAssetId: action.assetId || clip?.assetId, status: "PENDING_REVIEW",
      explanation: assembly ? "此操作属于同一时间线方案，只有全部接受才可执行。" : "此操作属于同一批排序，只有全部接受才可执行。",
      compiledAction: { actionIndex: i, actionType: action.type, targetId: action.targetId, intervalId: interval.id,
        validationStatus: "VALIDATED", mappingStatus: "COMPILED", reason: action.reason } };
  });
  const planEvidence = parsePlanEvidence({ schemaVersion: 2, planId: "plan-" + proposalId, lifecycleStatus: "PENDING_REVIEW",
    entries, summary: { resolvedIntervalCount: actions.length, unresolvedIntervalCount: 0, compiledActionCount: actions.length, averageSemanticScore: null,
      narrativeEvidenceAvailable: false, preProjectReference: fingerprint } });
  return { status: "READY", proposal: { schemaVersion: 1, proposalId, status: "PENDING_REVIEW", sourceProjectFingerprint: fingerprint,
    matchingIntervals: intervals, rankedCandidateSets: [],
    narrativePlan: { intervalPlans: [], totalLocalScore: 0, totalNarrativeScore: 0, totalSequenceScore: 0, totalSemanticScore: 0,
      totalSequenceRepetitionPenalty: 0, unresolvedIntervalIds: [] },
    compiledPlan: { schemaVersion: 1, mode: assembly ? "SEMANTIC_ASSEMBLY" : "SEMANTIC_REORDER", status: "VALIDATED", sourceNarrativeReference: proposalId, canonicalPlan,
      intervalActionMap, unresolvedIntervalIds: [], unsupportedIntervalIds: [], warnings: [], errors: [],
      canonicalValidation: { parser: "parseAIEditingPlan", valid: true } },
    trustedPreExecutionProject: cloneProject(project), planEvidence,
    proposalEntries: entries.map((entry, i) => ({ proposalEntryId: entry.proposalEntryId, intervalId: entry.intervalId,
      actionIndex: i, targetId: actions[i].targetId, selectedAssetId: entry.selectedAssetId, candidateAlternativeAssetIds: [] })),
    evidenceMetadata: { videoAnalysisVersions: [], providerCalls: 0, networkCalls: 0 },
    semanticReorder: { matches, before, after: next.tracks.find((item) => item.id === trackId)!.clips.map((clip) => clip.name),
      ownerUserId: input.ownerUserId, song: input.song, assembly },
  } };
}
