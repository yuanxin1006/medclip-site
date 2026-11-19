"use client";

import { useEffect, useRef, useState } from "react";
import type { SongSourceRange } from "../editor-song-range";

export type SubtitleAudioPart = {
  url: string;
  endMs: number;
  sourceMs: number;
  rate: number;
};
export type SubtitleListenRequest = { startMs: number; endMs: number };

export function SubtitleAudioPreview({ range, locate, request, onPosition, active }: {
  range: SongSourceRange;
  locate: (positionMs: number) => SubtitleAudioPart | undefined;
  request: SubtitleListenRequest | null;
  onPosition: (positionMs: number) => void;
  active: boolean;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const frame = useRef(0);
  const generation = useRef(0);
  const position = useRef(range.sourceInMs);
  const [current, setCurrent] = useState(position.current);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState("");
  const setPosition = (ms: number) => { position.current = ms; setCurrent(ms); onPosition(ms); };
  const stop = () => {
    generation.current++;
    cancelAnimationFrame(frame.current);
    audio.current?.pause();
    setPlaying(false);
  };
  const fail = () => { stop(); setError("这个位置没有可试听的音轨，或浏览器无法播放。"); };
  const play = (startMs: number, endMs: number) => {
    stop();
    setError("");
    const token = generation.current;
    const start = Math.max(range.sourceInMs, startMs);
    const end = Math.min(range.sourceOutMs, endMs);
    if (!active || end <= start) return;
    function playPart(at: number) {
      const media = audio.current;
      const part = locate(at);
      if (!media || !part || part.endMs <= at) { fail(); return; }
      const boundary = Math.min(part.endMs, end);
      const last = locate(boundary - 1);
      const sourceEndMs = last?.url === part.url ? last.sourceMs + last.rate : undefined;
      const url = sourceEndMs === undefined ? part.url : part.url + "#t=" + part.sourceMs / 1000 + "," + sourceEndMs / 1000;
      if (media.src !== url) media.src = url;
      media.currentTime = part.sourceMs / 1000;
      media.playbackRate = part.rate;
      setPosition(at);
      void media.play().then(() => {
        if (generation.current !== token) return;
        setPlaying(true);
        let lastSource = part.sourceMs, cursor = at;
        const tick = () => {
          if (generation.current !== token) return;
          const source = media.currentTime * 1000;
          const step = locate(Math.min(part.endMs - 1, Math.round(cursor)));
          if (!step) { fail(); return; }
          cursor += Math.max(0, source - lastSource) / step.rate;
          lastSource = source;
          if (cursor >= boundary - 1 || media.ended || media.paused) {
            if (boundary >= end) {
              stop();
              if (sourceEndMs !== undefined) media.currentTime = sourceEndMs / 1000;
              setPosition(end);
            }
            else playPart(boundary);
            return;
          }
          setPosition(Math.round(cursor));
          media.playbackRate = step.rate;
          frame.current = requestAnimationFrame(tick);
        };
        frame.current = requestAnimationFrame(tick);
      }).catch(() => { if (generation.current === token) fail(); });
    }
    playPart(start);
  };
  useEffect(() => {
    if (!active) stop();
    return () => { generation.current++; cancelAnimationFrame(frame.current); audio.current?.pause(); };
  }, [active]);
  useEffect(() => {
    if (request && active) play(request.startMs, request.endMs);
    // Only an explicit cue click supplies a new request object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);
  return <section className="subtitle-audio-preview" aria-label="字幕识别区间试听">
    <p>音源全长 {range.sourceDurationMs} ms · 源区间 {range.sourceInMs}–{range.sourceOutMs} ms · 有效 {range.sourceOutMs - range.sourceInMs} ms</p>
    <audio ref={audio} preload="metadata" aria-label="字幕选区播放器" />
    <div className="subtitle-audio-controls">
      <button className="flow-secondary" type="button" onClick={() => playing ? stop() :
        play(position.current < range.sourceOutMs ? position.current : range.sourceInMs, range.sourceOutMs)}>{playing ? "暂停识别区间试听" : "试听识别区间"}</button>
      <label>区间播放位置 <input type="range" min={0} max={range.sourceOutMs - range.sourceInMs}
        value={current - range.sourceInMs} onChange={(event) => {
          stop();
          setPosition(range.sourceInMs + Number(event.target.value));
        }} /></label>
    </div>
    <small>区间 {current - range.sourceInMs} ms · 源 {current} ms</small>
    {error && <p role="alert">{error}</p>}
  </section>;
}

