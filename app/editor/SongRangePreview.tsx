import type { SelectedLyricSong } from "../editor-song-range";

export function SongRangeSummary({ song }: { song: SelectedLyricSong }) {
  return <p aria-label="本次歌曲选区">原歌曲 {song.sourceDurationMs} ms · 源区间 {song.sourceInMs}–{song.sourceOutMs} ms · 有效时长 {song.durationMs} ms</p>;
}
