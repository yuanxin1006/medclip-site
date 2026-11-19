"use client";

import { useEffect, useRef, useState } from "react";
import { LOCAL_VIDEO_SEARCH, locateVideoContent, rankVideoSearch, rankVideoSubject, type LocalVideoSearchResult } from "../editor-local-video-search";
import { isTimedMatchSegment, videoMatchSegments, type TextVideoMatchMode, type TextVideoSegment, type TimedMatchSegment } from "../editor-text-video-match";
import type { TimelineCaption, TimelineClip } from "../editor-core";
import type { FrameVisionEvidence } from "./FrameVisionPanel";
import { digestSourceFile } from "./restore-visual-observation";

export type VisualMatchCandidate = Readonly<{
  cutMs: number; requirement: string; assetId: string; sourceAssetDigest: string; requestId: string;
  timedSegments?: readonly TimedMatchSegment[];
}>;

export function LocalVideoSearchPanel({ assetId, sourceUrl, sourceFile, durationMs, ownerUserId, observation, initialRequirement,
  captions, timelineClips, lyrics, onEditLyrics, classify, onUseCandidate }: {
  assetId: string; sourceUrl: string; sourceFile: File; durationMs: number; ownerUserId?: string;
  observation: FrameVisionEvidence | null; initialRequirement: string;
  captions: readonly TimelineCaption[]; timelineClips: readonly TimelineClip[]; lyrics: string; onEditLyrics: () => void;
  classify: Parameters<typeof locateVideoContent>[0]["classify"];
  onUseCandidate: (candidate: VisualMatchCandidate) => void;
}) {
  const [mode, setMode] = useState<TextVideoMatchMode>("requirement");
  const [requirement, setRequirement] = useState(initialRequirement);
  const [useCaptionTimesForLyrics, setUseCaptionTimesForLyrics] = useState(false);
  const [analysis, setAnalysis] = useState<{ result: LocalVideoSearchResult; segments: TextVideoSegment[] } | null>(null);
  const [selectedFrames, setSelectedFrames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);

  useEffect(() => {
    if (mode === "lyrics" && !useCaptionTimesForLyrics) {
      operation.current?.abort();
      setAnalysis(null);
      setSelectedFrames({});
      setError("");
    }
  }, [lyrics]);
  const result = analysis?.result;
  const segments = analysis?.segments;
  const rankingInput = result ? { ...result, ownerUserId, observation, classifierSource: "LOCAL_CLIP" as const } : null;
  const rows = rankingInput && segments ? segments.map((segment) => {
    const choices = rankVideoSubject(segment.text, rankingInput);
    const hit = choices.find((choice) => choice.frameId === selectedFrames[segment.id]) ?? choices[0] ?? null;
    return { segment, choices, hit };
  }) : [];
  const ranked = rankingInput && rankVideoSearch({ ...rankingInput, selectedHits: rows.map((row) => row.hit) });
  const boundary = ranked?.boundary;
  const timedSegments = segments?.every(isTimedMatchSegment) ? segments : undefined;
  const rangesFromTimeline = rows.map(({ hit }) => hit ? timelineClips.filter((clip) => clip.assetId === assetId
    && clip.sourceInMs <= hit.sourceTimeMs && hit.sourceTimeMs < clip.sourceOutMs) : []);
  const existingSeparation = rows.length === 2 && rangesFromTimeline.every((clips) => clips.length === 1)
    && rangesFromTimeline[0][0].id !== rangesFromTimeline[1][0].id;
  const canReview = Boolean(!existingSeparation && boundary && ranked?.reviewWindow && rows.length === 2 && observation?.requestId
    && rows.every((row, index) => row.hit?.source === "LIVE_UPSTREAM" && row.hit.frameId === observation.observations[index]?.frameId)
    && (mode !== "lyrics" || timedSegments));
  const clear = () => { setAnalysis(null); setSelectedFrames({}); setError(""); };

  useEffect(() => {
    if (analysis?.segments.some((segment) => isTimedMatchSegment(segment) && !captions.some((caption) =>
      caption.id === segment.id && caption.text === segment.text && caption.startMs === segment.startMs && caption.endMs === segment.endMs))) {
      setAnalysis(null);
      setError("字幕已变化，请重新匹配。");
    }
  }, [captions, analysis]);

  async function locate() {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    clear();
    try {
      const segments = videoMatchSegments({ mode, requirement, captions, lyrics, useCaptionTimesForLyrics });
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(LOCAL_VIDEO_SEARCH.timeoutMs)]);
      const sourceAssetDigest = await digestSourceFile(sourceFile, signal);
      const result = await locateVideoContent({ source: { assetId, sourceUrl, name: sourceFile.name, kind: "video", assetDurationMs: durationMs },
        sourceAssetDigest, requirement: mode === "requirement" ? requirement : segments[0].text,
        matchingSubjects: segments.map((segment) => segment.text), ownerUserId, observation, signal, classify, classifierSource: "LOCAL_CLIP" });
      if (!signal.aborted) setAnalysis({ result, segments });
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "视频画面匹配暂不可用。");
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  return <section className="vision-frame-panel" aria-label="文字匹配视频画面">
    <label>文字来源 <select value={mode} disabled={busy} onChange={(event) => { setMode(event.target.value as TextVideoMatchMode); clear(); }}>
      <option value="requirement">自然语言要求</option>
      <option value="subtitles">现有时间码字幕</option>
      <option value="lyrics">歌词</option>
    </select></label>
    {mode === "requirement" && <label>想找哪些画面？
      <input value={requirement} onChange={(event) => { setRequirement(event.target.value); clear(); }}
        maxLength={LOCAL_VIDEO_SEARCH.maxRequirementChars} placeholder="用「再接上」描述两个画面" disabled={busy} />
    </label>}
    {mode === "subtitles" && <p>读取当前字幕 {captions.length} 段，保留原时间码。</p>}
    {mode === "lyrics" && <>
      <label><input type="checkbox" checked={useCaptionTimesForLyrics} disabled={busy || !captions.length}
        onChange={(event) => { setUseCaptionTimesForLyrics(event.target.checked); clear(); }} />当前时间码字幕就是这首歌的歌词</label>
      {!useCaptionTimesForLyrics && <button type="button" className="flow-link" onClick={onEditLyrics}>编辑本次使用的普通歌词</button>}
      {!useCaptionTimesForLyrics && <p>没有歌词时间码，仅推荐画面。</p>}
    </>}
    <button className="flow-primary" type="button" disabled={busy} onClick={() => void locate()}>
      {busy ? "正在匹配本地画面…" : "匹配视频画面"}
    </button>
    {error && <p role="alert">{error}</p>}
    {result && ranked && <>
      <p role="status">{rows.filter((row) => row.hit).length} / {rows.length} 段找到候选画面 · {sourceFile.name}</p>
      <ol>
        {rows.map(({ segment, choices, hit }, i) => <li key={segment.id}>
          <strong>{segment.text}</strong>{isTimedMatchSegment(segment) && <p>原时间轴：{segment.startMs}–{segment.endMs} ms</p>}
          {hit ? <>
            <p>源视频取样 {hit.sourceTimeMs} ms · {hit.source === "LIVE_UPSTREAM" ? "已保存的真实观察" : "本地 CLIP 候选，需核对"}</p>
            {hit.previewImage && /* Local JPEG only. */ <img className="vision-match-image" src={hit.previewImage}
              alt={`候选画面 ${hit.sourceTimeMs} ms`} width={160} />}
            {existingSeparation ? <p>现有时间线源范围：{rangesFromTimeline[i][0].sourceInMs}–{rangesFromTimeline[i][0].sourceOutMs} ms</p>
              : boundary && rows.length === 2 ? <p>待核对源范围：{i === 0 ? 0 : boundary.estimateMs}–{i === 0 ? boundary.estimateMs : result.request.durationMs} ms</p> : null}
            {hit.description && <p>{hit.description}</p>}
            {hit.uncertainty && <p>不确定性：{hit.uncertainty}</p>}
            {choices.length > 1 && <label>候选画面 {i + 1}
              <select value={hit.frameId} onChange={(event) => setSelectedFrames({ ...selectedFrames, [segment.id]: event.target.value })}>
                {choices.map((choice) => <option key={choice.frameId} value={choice.frameId}>{choice.sourceTimeMs} ms · {choice.source === "LIVE_UPSTREAM" ? "真实观察" : "本地候选"}</option>)}
              </select>
            </label>}
          </> : <p>没有找到足够支持的候选画面。</p>}
        </li>)}
      </ol>
      {existingSeparation ? <p role="note">两条推荐已分别落在当前时间线片段中。请核对片段与原文字时间的对应关系。</p> : boundary ? <p role="note">
        {boundary.confidence === "stronger-visual-change" ? "较强视觉变化，仍待确认" : "低置信度变化，可能是持续运动"}
        ：{boundary.startMs}–{boundary.endMs} ms。建议从 {boundary.estimateMs} ms 开始核对。
        待核对范围：0–{boundary.estimateMs} ms、{boundary.estimateMs}–{result.request.durationMs} ms。
      </p> : ranked.reviewWindow ? <p>
        未定位到独立边界。请在 {ranked.reviewWindow.startMs}–{ranked.reviewWindow.endMs} ms 之间播放核对。
      </p> : ranked.singleReviewRange ? <p>待核对范围：{ranked.singleReviewRange.startMs}–{ranked.singleReviewRange.endMs} ms。</p>
        : <p>范围未验证。请从推荐画面的取样位置播放核对。</p>}
      {canReview && boundary && <button className="flow-secondary" type="button" onClick={() =>
        onUseCandidate({ cutMs: boundary.estimateMs, requirement: segments!.map((segment) => isTimedMatchSegment(segment)
          ? `${segment.startMs}–${segment.endMs} ms ${segment.text}` : segment.text).join("；"), assetId,
          sourceAssetDigest: result.request.sourceAssetDigest, requestId: observation!.requestId!, timedSegments })}>填入待确认范围</button>}
      {result.clipError && <p>部分本地画面没有模型结果。</p>}
    </>}
  </section>;
}
