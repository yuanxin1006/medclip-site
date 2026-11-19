import { createFullAudioSelection, type AudioSelection, type TimelineCaption } from "./editor-core.ts";

export type SongSourceRange = Readonly<{ sourceDurationMs: number; sourceInMs: number; sourceOutMs: number }>;
export type EffectiveSongRange = SongSourceRange & Readonly<{
  songAssetId: string; selectedSongDurationMs: number; revision: string;
}>;
export type SelectedLyricSong = EffectiveSongRange & Readonly<{ id: string; name: string; url: string; digest: string; durationMs: number }>;

export function audioSelectionForSong(durationMs: number, range?: SongSourceRange): AudioSelection {
  if (!range) return createFullAudioSelection(durationMs);
  const { sourceDurationMs, sourceInMs, sourceOutMs } = range;
  if (![sourceDurationMs, sourceInMs, sourceOutMs, durationMs].every(Number.isSafeInteger)
    || sourceInMs < 0 || sourceOutMs > sourceDurationMs || durationMs < 50 || sourceOutMs - sourceInMs !== durationMs) {
    throw new Error("歌曲源区间无效，或与目标时间线长度不一致。");
  }
  return { mode: sourceInMs === 0 && sourceOutMs === sourceDurationMs ? "full" : "range",
    sourceDurationMs, sourceInMs, sourceOutMs, selectedDurationMs: durationMs };
}

export function selectedLyricSong(audio: { id: string; name: string; url?: string; digest?: string; duration: number } | undefined,
  selection: AudioSelection): SelectedLyricSong | undefined {
  if (!audio?.url?.startsWith("blob:") || !audio.digest || !/^[0-9a-f]{64}$/.test(audio.digest)
    || Math.round(audio.duration * 1000) !== selection.sourceDurationMs) return undefined;
  try {
    const range = audioSelectionForSong(selection.selectedDurationMs, selection);
    return { id: audio.id, songAssetId: audio.id, name: audio.name, url: audio.url, digest: audio.digest,
      sourceDurationMs: range.sourceDurationMs, sourceInMs: range.sourceInMs, sourceOutMs: range.sourceOutMs,
      durationMs: range.selectedDurationMs, selectedSongDurationMs: range.selectedDurationMs,
      revision: [audio.id, audio.digest, range.sourceDurationMs, range.sourceInMs, range.sourceOutMs].join(":") };
  } catch { return undefined; }
}

export function projectSongCaptions(source: readonly TimelineCaption[], range: SongSourceRange, timelineOriginMs = 0): TimelineCaption[] {
  if (!Number.isSafeInteger(timelineOriginMs) || timelineOriginMs < 0) throw new Error("时间线起点无效。");
  return source.flatMap((cue) => {
    const start = cue.lyricSourceStartMs ?? cue.startMs, end = cue.lyricSourceEndMs ?? cue.endMs;
    const clippedStart = Math.max(start, range.sourceInMs), clippedEnd = Math.min(end, range.sourceOutMs);
    if (clippedEnd <= clippedStart) return [];
    const clipped = clippedStart !== start || clippedEnd !== end;
    const sourceNeedsReview = cue.lyricSourceNeedsReview ?? (!!cue.needsReview && !cue.boundaryClipped);
    return [{ ...cue, startMs: timelineOriginMs + (clippedStart - range.sourceInMs), endMs: timelineOriginMs + (clippedEnd - range.sourceInMs),
      lyricSourceStartMs: start, lyricSourceEndMs: end, lyricSourceNeedsReview: sourceNeedsReview,
      boundaryClipped: clipped, needsReview: sourceNeedsReview || clipped }];
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export function sameSongSelection(current: AudioSelection, expected: AudioSelection) {
  return current.sourceDurationMs === expected.sourceDurationMs && current.sourceInMs === expected.sourceInMs
    && current.sourceOutMs === expected.sourceOutMs && current.selectedDurationMs === expected.selectedDurationMs;
}

export function mergeCurrentSongCaptions(archive: readonly TimelineCaption[], current: readonly TimelineCaption[], selectedInMs: number): TimelineCaption[] {
  const merged = new Map(archive.map((cue) => [cue.id, cue]));
  for (const cue of current) {
    const saved = merged.get(cue.id);
    const projectedStart = Math.max(0, (cue.lyricSourceStartMs ?? cue.startMs + selectedInMs) - selectedInMs);
    const wasEdited = !cue.boundaryClipped && (cue.startMs !== projectedStart
      || cue.endMs !== (cue.lyricSourceEndMs ?? cue.endMs + selectedInMs) - selectedInMs);
    const startMs = wasEdited ? cue.startMs + selectedInMs : cue.lyricSourceStartMs ?? cue.startMs + selectedInMs;
    const endMs = wasEdited ? cue.endMs + selectedInMs : cue.lyricSourceEndMs ?? cue.endMs + selectedInMs;
    merged.set(cue.id, { ...cue, startMs, endMs, lyricSourceStartMs: startMs, lyricSourceEndMs: endMs,
      lyricTextSource: saved && saved.text !== cue.text ? "USER_REVISED" : cue.lyricTextSource,
      lyricTimingSource: wasEdited ? "USER_SET" : cue.lyricTimingSource,
      boundaryClipped: false, needsReview: cue.lyricSourceNeedsReview ?? (cue.needsReview && !cue.boundaryClipped) });
  }
  return [...merged.values()];
}
