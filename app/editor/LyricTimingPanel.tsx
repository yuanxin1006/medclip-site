"use client";

import { useEffect, useRef, useState } from "react";
import { hasValidLyricRange, lyricTimingRowsInRange, LYRIC_ALIGNMENT_LIMITS, splitPlainLyrics, toReviewedLyricCaptions, type LyricTimingRow } from "../editor-lyric-alignment";
import { projectSongCaptions, type SongSourceRange } from "../editor-song-range";
import type { TimelineCaption } from "../editor-core";

export type TranscriptAudioRange = SongSourceRange & { identity: string; digest?: string };

export function LyricTimingPanel({ song, lyrics, setLyrics, busy, progress, hasCaptions, reviewed, align, apply, formatSrt, playhead, onListen }: {
  song?: TranscriptAudioRange; lyrics: string; setLyrics: (text: string) => void;
  busy: boolean; progress: string; hasCaptions: boolean; reviewed: readonly TimelineCaption[];
  playhead: number; onListen: (startMs: number, endMs: number) => void;
  align: (song: TranscriptAudioRange, lyrics: readonly string[], signal: AbortSignal) => Promise<LyricTimingRow[]>;
  apply: (captions: TimelineCaption[], song: TranscriptAudioRange, replaceExisting: boolean) => void;
  formatSrt: (captions: TimelineCaption[]) => string;
}) {
  const [savedRows, setRows] = useState<LyricTimingRow[]>([]);
  const [boundRange, setBoundRange] = useState<TranscriptAudioRange>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [selected, setSelected] = useState(0);
  const [boundLyrics, setBoundLyrics] = useState("");
  const active = useRef<AbortController | null>(null);
  const nextFocus = useRef<HTMLButtonElement[]>([]);
  useEffect(() => () => active.current?.abort(), []);
  const stale = savedRows.length > 0 && (lyrics !== boundLyrics || boundRange?.identity !== song?.identity);
  const rangeChanged = !!song && !!boundRange && (song.sourceInMs !== boundRange.sourceInMs || song.sourceOutMs !== boundRange.sourceOutMs);
  const inRange = (row: LyricTimingRow) => !!song && hasValidLyricRange(row, song.sourceOutMs) && row.startMs >= song.sourceInMs;
  const rows = lyricTimingRowsInRange(savedRows, song?.sourceInMs ?? 0, song?.sourceOutMs ?? 0);

  async function run() {
    if (!song || active.current || busy) return;
    setError(""); setStatus(""); setReplaceExisting(false);
    try {
      const phrases = splitPlainLyrics(lyrics);
      const controller = new AbortController();
      active.current = controller;
      setRunning(true);
      const result = await align(song, phrases, controller.signal);
      if (controller.signal.aborted) return;
      const merged = result.map((row) => {
        const local = !stale && savedRows.find((item) => item.id === row.id && item.text === row.text && (item.confirmed || item.edited) && inRange(item));
        if (local) return local;
        const saved = reviewed.find((cue) => cue.id === row.id && cue.text === row.text && (cue.provenance === "REVIEWED_LYRIC" || (cue.provenance === "MANUAL" && cue.lyricTimingSource))
          && !cue.lyricSourceNeedsReview);
        const startMs = saved?.lyricSourceStartMs ?? saved?.startMs, endMs = saved?.lyricSourceEndMs ?? saved?.endMs;
        return startMs !== undefined && endMs !== undefined && startMs >= song.sourceInMs && endMs <= song.sourceOutMs
          ? { ...row, id: saved?.id ?? row.id, startMs, endMs, confirmed: true, textSource: saved?.lyricTextSource,
              timingSource: saved?.lyricTimingSource, reason: "沿用已确认的原歌词和源时间。" } : row;
      });
      setBoundLyrics(lyrics);
      setBoundRange(song);
      setRows(merged);
      setSelected(0);
      const matched = result.filter((row) => row.startMs !== null).length;
      setStatus("已拆分 " + result.length + " 句 · " + matched + " 句有识别时间候选 · " + (result.length - matched) + " 句待定位。全部候选需试听确认。");
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) setError(cause instanceof Error ? cause.message : "歌曲校准失败。");
    } finally {
      if (active.current?.signal.aborted) setStatus("已取消本地歌曲分析。");
      active.current = null;
      setRunning(false);
    }
  }

  function listen(index: number) {
    const row = rows[index];
    setSelected(index);
    if (row.startMs !== null && row.endMs !== null && inRange(row)) onListen(row.startMs, row.endMs);
  }

  function update(index: number, field: "startMs" | "endMs", value: number | null) {
    setRows((all) => all.map((row, i) => i === index ? { ...row, [field]: value, confirmed: false, edited: true } : row));
  }

  function exportOrApply(mode: "export" | "apply") {
    setError(""); setStatus("");
    if (!song || stale) return;
    try {
      const captions = toReviewedLyricCaptions(rows, song.sourceDurationMs, song.digest);
      if (!captions.length) throw new Error("请先确认至少一句歌词时间。");
      if (mode === "apply") {
        apply(captions, song, replaceExisting);
        setStatus("已应用 " + captions.length + " 句已确认字幕。");
        return;
      }
      const link = document.createElement("a");
      const url = URL.createObjectURL(new Blob([formatSrt(projectSongCaptions(captions, song))], { type: "application/x-subrip;charset=utf-8" }));
      link.href = url;
      link.download = "已校对原稿.srt";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus("已导出 " + captions.length + " 句已确认歌词。");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法使用歌词时间。"); }
  }

  const confirmed = rows.filter((row) => row.confirmed).length;
  return <section className="subtitle-transcript-review" aria-label="原稿时间校对">
      <label>已有原始文稿<textarea id="editor-source-transcript" rows={4} maxLength={10_000} value={lyrics} disabled={running}
        placeholder="粘贴歌词或讲话稿，保留重复唱段和原文用词"
        onChange={(event) => setLyrics(event.target.value)} /></label>
      {!song && <p>请先选择可试听的音源。</p>}
      {lyrics.length > LYRIC_ALIGNMENT_LIMITS.chars && <p>自动校准每次最多处理 {LYRIC_ALIGNMENT_LIMITS.chars} 个字符，请缩短本次校准的歌词。</p>}
      <button className="flow-primary" type="button" onClick={() => void run()} disabled={!song || !lyrics.trim() || lyrics.length > LYRIC_ALIGNMENT_LIMITS.chars || busy || running}>自动生成待校对时间</button>
      {running && <><span role="status">{progress}</span><button type="button" onClick={() => active.current?.abort()}>停止歌曲分析</button></>}
      {status && <p role="status">{status}</p>}{error && <p role="alert">{error}</p>}
      {stale && <p role="status">原稿或识别音源已变更，请重新校准。</p>}
      {rangeChanged && !stale && <p role="status">音频选区已变化。仍完整落在选区内的修正予以保留，受切边影响的句子需要重新核对。</p>}
      {rows.length > 0 && song && <>
        <p>已确认 {confirmed}/{rows.length} 句 · 源播放头 {playhead} ms · 成片 {Math.max(0, playhead - song.sourceInMs)} ms</p>
        <ol>{rows.map((row, index) => <li key={row.id} aria-current={selected === index ? "true" : undefined}>
          <strong>{row.text}</strong>
          <p>{row.reason ?? (row.evidence && (row.evidence.source === "LOCAL_WHISPER_WINDOW" ? "本地听辨窗口 · 边界较粗" : "本地 Whisper 词段时间")
            + " · 词句匹配 " + Math.round(row.evidence.textScore * 100) + "%")}</p>
          {row.evidence && <small>识别依据 {row.evidence.words.map((word) => word.text).join(" ")} · {row.evidence.words[0].startMs}–{row.evidence.words.at(-1)?.endMs} ms</small>}
          <div>
            <button ref={(node) => { if (node) nextFocus.current[index] = node; }} type="button" onClick={() => listen(index)}>试听本句</button>
            <button type="button" disabled={index + 1 >= rows.length} onClick={() => {
              listen(index + 1);
              nextFocus.current[index + 1]?.focus();
            }}>下一句</button>
            <label>源起点 ms <input type="number" min={song.sourceInMs} max={song.sourceOutMs} disabled={stale || running || busy} value={row.startMs ?? ""}
              onChange={(event) => update(index, "startMs", event.target.value === "" ? null : event.target.valueAsNumber)} /></label>
            <label>源终点 ms <input type="number" min={song.sourceInMs} max={song.sourceOutMs} disabled={stale || running || busy} value={row.endMs ?? ""}
              onChange={(event) => update(index, "endMs", event.target.value === "" ? null : event.target.valueAsNumber)} /></label>
            <button type="button" disabled={stale || running || busy} onClick={() => update(index, "startMs", playhead)}>起点用播放头</button>
            <button type="button" disabled={stale} onClick={() => update(index, "endMs", playhead)}>终点用播放头</button>
            <button type="button" disabled={stale || running || busy || !inRange(row)} onClick={() =>
              setRows((all) => all.map((item, i) => i === index ? { ...item, confirmed: !row.confirmed } : item))}>
              {row.confirmed ? "取消本句确认" : "确认本句时间"}
            </button>
          </div>
        </li>)}</ol>
        {hasCaptions && <label><input type="checkbox" checked={replaceExisting} onChange={(event) => setReplaceExisting(event.target.checked)} /> 用本次已确认原稿替换现有字幕</label>}
        <button type="button" disabled={!confirmed || stale || running || busy} onClick={() => exportOrApply("export")}>导出已确认 SRT</button>
        <button type="button" disabled={!confirmed || stale || running || busy || (hasCaptions && !replaceExisting)} onClick={() => exportOrApply("apply")}>应用已确认字幕</button>
      </>}
    </section>;
}
