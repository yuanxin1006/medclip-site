import { parseEditorProject, type EditorProject } from "../../app/editor-core.ts";

export type VideoProjectAudioMode = "original" | "external" | "mix" | "silent";
export type ProjectFileRef = Readonly<{ id: string; name: string; sha256: string; durationMs: number }>;
export type SavedVideoProject = {
  version: 1;
  timeline: EditorProject;
  audio: { mode: VideoProjectAudioMode; originalVolume: number; musicVolume: number };
  files: { visual: ProjectFileRef[]; mainAudio: ProjectFileRef[]; secondaryAudio: ProjectFileRef[] };
};

function parseFiles(value: unknown): ProjectFileRef[] | null {
  if (!Array.isArray(value) || value.length > 300) return null;
  const ids = new Set<string>();
  const result: ProjectFileRef[] = [];
  for (const item of value) {
    if (!item || typeof item.id !== "string" || !item.id || ids.has(item.id)
      || typeof item.name !== "string" || !item.name || !/^[a-f0-9]{64}$/.test(item.sha256)
      || !Number.isSafeInteger(item.durationMs) || item.durationMs <= 0) return null;
    ids.add(item.id);
    result.push({ id: item.id, name: item.name, sha256: item.sha256, durationMs: item.durationMs });
  }
  return result;
}

export function parseSavedVideoProject(raw: unknown): SavedVideoProject | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Partial<SavedVideoProject>;
  const audio = data.audio;
  if (data.version !== 1 || !data.timeline || !audio || !data.files
    || !["original", "external", "mix", "silent"].includes(audio.mode)
    || ![audio.originalVolume, audio.musicVolume].every((volume) => Number.isFinite(volume) && volume >= 0 && volume <= 1)) return null;
  const timeline = parseEditorProject(JSON.stringify(data.timeline));
  const visual = parseFiles(data.files.visual);
  const mainAudio = parseFiles(data.files.mainAudio);
  const secondaryAudio = parseFiles(data.files.secondaryAudio);
  if (!timeline || !visual || !mainAudio || !secondaryAudio
    || !Array.isArray(timeline.assets) || !timeline.tracks.every((track) => track && Array.isArray(track.clips))
    || !timeline.tracks.some((track) => track.type === "video" && track.clips.length)
    || visual.length !== timeline.assets.length
    || !timeline.assets.every((asset) => asset && visual.some((file) => file.id === asset.id && file.durationMs === asset.durationMs))
    || secondaryAudio.length !== timeline.secondaryAudioClips?.length
    || !timeline.secondaryAudioClips.every((clip) => secondaryAudio.some((file) => file.id === clip.id && file.durationMs === clip.sourceDurationMs))
    || (typeof timeline.primarySongAssetId === "string" && !mainAudio.some((file) => file.id === timeline.primarySongAssetId && file.sha256 === timeline.primarySongDigest))
    || ((audio.mode === "external" || audio.mode === "mix") && Math.abs(mainAudio.reduce((sum, file) => sum + file.durationMs, 0) - timeline.audioSelection.sourceDurationMs) > mainAudio.length)) return null;
  return {
    version: 1,
    timeline: { ...timeline, secondaryAudioClips: timeline.secondaryAudioClips.map((clip) => ({ ...clip, sourceUrl: "" })) },
    audio: { mode: audio.mode, originalVolume: audio.originalVolume, musicVolume: audio.musicVolume },
    files: { visual, mainAudio, secondaryAudio },
  };
}

