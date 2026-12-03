"use client";

import { useEffect, useRef, useState } from "react";
import { describeProductionVideo } from "../editor-production-vision";
import { readVideoSourceRange } from "../editor-video-source-range";
import { LOCAL_VIDEO_SEARCH, locateVideoContent, videoSearchLabels } from "../editor-local-video-search";
import { orderedVisualSubjects, rankAcrossVideos, type IndexedVideo } from "../editor-multi-video-match";
import type { MatchedVideoHit } from "../editor-semantic-reorder";
import { hasReviewedLyricTiming, type TimelineCaption, type TimelineClip } from "../editor-core";
import { isClinicalLyricAction, looksLikeLyricActions, segmentLyricActions, MAX_LYRIC_CHARS, type LyricActionTarget } from "../editor-lyric-actions";
import type { LyricClipSelection } from "../editor-lyric-windows";
import type { LyricsCoverageRequest } from "../editor-lyrics-coverage";
import type { SelectedLyricSong } from "../editor-song-range";
import { SongRangeSummary } from "./SongRangePreview";
import { LyricActionResults } from "./LyricActionResults";
import { digestSourceFile, restoreVisualObservation } from "./restore-visual-observation";

export type VideoInput = Readonly<{ id: string; name: string; url: string; file: File; durationMs: number }>;

export function MultiVideoMatchPanel({ videos, captions, timelineClips, ownerUserId, classify, onPlan, onInvalidate, lyrics, song, onAddMedia, onEditLyrics }: {
  videos: readonly VideoInput[];
  captions: readonly TimelineCaption[];
  timelineClips: readonly TimelineClip[];
  ownerUserId?: string;
  classify: Parameters<typeof locateVideoContent>[0]["classify"];
  onPlan: (matches: readonly MatchedVideoHit[], requirement: string, timedCueIds?: readonly string[], lyricClips?: readonly LyricClipSelection[], coverage?: LyricsCoverageRequest) => string;
  lyrics: string; song?: SelectedLyricSong;
  onEditLyrics: () => void;
  onInvalidate: () => void;
  onAddMedia: () => void;
}) {
  const { durationMs: songDurationMs, digest: songDigest } = song ?? {};
  const [requirement, setRequirement] = useState("");
  type MatchSource = "request" | "srt" | "lyrics" | "actions";
  const [source, setSource] = useState<MatchSource>();
  const mode = source ?? (captions.length ? "actions" : "lyrics");
  const [result, setResult] = useState<{ indexed: IndexedVideo[]; subjects: string[]; cues?: TimelineCaption[]; targets?: LyricActionTarget[]; elapsedMs: number; reused: number; run: number; plainLyrics?: string; source: MatchSource; requirement: string } | null>(null);
  const [progress, setProgress] = useState(0);
  const [issues, setIssues] = useState<string[]>([]);
  const cache = useRef(new Map<string, { file: File; value: IndexedVideo; labels: string }>());
  const [choices, setChoices] = useState<Record<number, string>>({});
  const [editedOrder, setEditedOrder] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [visionConsent, setVisionConsent] = useState(false);
  const [message, setMessage] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const assetScope = videos.map((video) => video.id + ":" + video.url).join("|");
  useEffect(() => {
    active.current?.abort();
    setBusy(false); setResult(null); setIssues([]); setProgress(0);
    for (const [id, value] of cache.current) if (!videos.some((video) => video.id === id && video.file === value.file)) cache.current.delete(id);
  }, [assetScope]);

  const rows = result && !result.targets ? rankAcrossVideos(result.subjects, result.indexed, ownerUserId) : [];
  const order = editedOrder.length === rows.length ? editedOrder : rows.map((_, i) => i);
  const manualChoice = (i: number): MatchedVideoHit | undefined => {
    const match = result?.indexed.find(({ video }) => video.assetId === choices[i]);
    const sample = match?.result.frames[0];
    return match && sample ? { video: match.video, hit: { subject: rows[i].subject, frameId: sample.frameId,
      sourceTimeMs: sample.sourceTimeMs, source: "USER_CONFIRMED", previewImage: sample.image, score: 0 } } : undefined;
  };
  const resolved = order.map((i) => rows[i].choices.find(({ video }) => video.assetId === choices[i])
    ?? manualChoice(i) ?? (rows[i].status === "matched" ? rows[i].choices[0] : undefined));
  const currentCues = (result?.plainLyrics === undefined || result.plainLyrics === lyrics) && (!result?.cues || (result.cues.length === captions.length && result.cues.every((cue) => captions.some((current) =>
    current.id === cue.id && current.text === cue.text && current.startMs === cue.startMs && current.endMs === cue.endMs
    && current.provenance === cue.provenance && current.lyricSongDigest === cue.lyricSongDigest && current.needsReview === cue.needsReview && current.videoClipId === cue.videoClipId))));
  const matchingSource = !result || (result.source === mode && (mode !== "request" || requirement === result.requirement));
  const distinct = matchingSource && currentCues && !busy && issues.length === 0 && result?.indexed.length === videos.length && rows.length >= 1 && rows.length <= 10
    && resolved.every((item) => item !== undefined) && new Set(resolved.map((item) => item?.video.digest)).size === rows.length;

  async function search() {
    if (active.current) return;
    if (!visionConsent || !ownerUserId) { setMessage("请登录并同意将取样画面发送给豆包。"); return; }
    setResult(null);
    setMessage("");
    setProgress(0);
    setIssues([]);
    setChoices({});
    setEditedOrder([]);
    onInvalidate();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      const cues = mode === "srt" || mode === "actions" ? [...captions].sort((a, b) => a.startMs - b.startMs) : undefined;
      const plainLyrics = mode === "lyrics" ? lyrics : undefined;
      const captionTargets = cues?.length ? segmentLyricActions({ captions: cues, songDigest, useExistingTiming: mode === "actions" }) : undefined;
      const hasSongRange = !!song && (song.sourceInMs !== 0 || song.sourceOutMs !== song.sourceDurationMs);
      const targets = mode === "actions" || mode === "lyrics" || (mode === "request" && looksLikeLyricActions(requirement))
        || (mode === "srt" && captionTargets && (hasSongRange || captionTargets.some((item) => item.actionConcept && isClinicalLyricAction(item.actionConcept))))
        ? captionTargets ?? segmentLyricActions({ text: mode === "request" ? requirement : lyrics }) : undefined;
      if (!targets && cues && (!cues.length || cues.some((cue, i) => !hasReviewedLyricTiming(cue, songDigest)
        || (i > 0 && cue.startMs < cues[i - 1].endMs)))) throw new Error("请先确认本地校准的歌词时间，或导入已核对的 SRT。");
      const subjects = targets ? [...new Set(targets.flatMap(({ actionConcept }) => actionConcept ? [actionConcept] : []))]
        : cues?.map((cue) => cue.text) ?? orderedVisualSubjects(requirement, captions);
      if (!targets && (!subjects.length || subjects.length > 10 || subjects.some((subject) => subject.length > LOCAL_VIDEO_SEARCH.maxRequirementChars))) {
        throw new Error("请提供 1–10 条有效的歌词或画面目标，每条最多 160 字。");
      }
      if (targets && subjects.length > LOCAL_VIDEO_SEARCH.maxActionLabels) throw new Error("本轮最多分析 " + LOCAL_VIDEO_SEARCH.maxActionLabels + " 种不同动作，请分段处理歌词。");
      const analysisText = (targets ? subjects[0] ?? "歌词动作" : mode === "request" ? requirement : subjects[0]).slice(0, LOCAL_VIDEO_SEARCH.maxRequirementChars);
      if (!videos.length || videos.length > 10) throw new Error("每批支持 1–10 个视频。");
      const started = performance.now();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(360_000)]);
      const indexed: IndexedVideo[] = [];
      const failures: string[] = [];
      const labels = JSON.stringify([Boolean(targets), videoSearchLabels(subjects)]);
      let reused = 0;
      for (const [i, video] of videos.entries()) {
        if (signal.aborted) break;
        try {
          if (!Number.isSafeInteger(video.durationMs) || video.durationMs <= 0) throw new Error("无法读取视频时长或解码格式，本批未分析此素材。");
          if (video.durationMs > LOCAL_VIDEO_SEARCH.maxDurationMs) throw new Error("超过 15 秒：全部源区间未覆盖，请先准备较短的素材。");
          const sourceRange = await readVideoSourceRange(video.file,video.durationMs);
          const durationMs = sourceRange.endMs;
          const stored = cache.current.get(video.id);
          const previous = stored?.file === video.file ? stored : undefined;
          if (previous && previous.labels === labels && previous.value.video.durationMs === durationMs) {
            indexed.push({...previous.value,video:{...previous.value.video,sourceStartMs:sourceRange.startMs}});
            reused++;
          } else {
            const digest = previous?.value.video.digest ?? await digestSourceFile(video.file, signal);
            let observation;
            if (ownerUserId && process.env.NEXT_PUBLIC_SUPABASE_URL === "http://127.0.0.1:39121") {
              try {
                const saved = await restoreVisualObservation({ ownerUserId, assetId: video.id, sourceUrl: video.url, durationMs: video.durationMs,
                  digest, signal, realOnly: true });
                if (saved) observation = { assetId: video.id, sourceUrl: video.url, ownerUserId, sourceAssetDigest: digest, source: saved.record.source,
                  requestId: saved.record.requestId, observations: saved.record.observations.map((item, i) => ({ ...item, previewImage: saved.images[i] })) };
              } catch { signal.throwIfAborted(); }
            }
            const result = await locateVideoContent({ source: { assetId: video.id, name: video.name, kind: "video", sourceUrl: video.url, assetDurationMs: durationMs },
              sourceAssetDigest: digest, requirement: analysisText, matchingSubjects: subjects, ownerUserId, observation, signal, classify, cachedFrames: previous?.value.result, actionSearch: !!targets, classifierSource: "LOCAL_CLIP",
              describeFrames: (_request, frameSignal) => describeProductionVideo({assetId:video.id,name:video.name,kind:"video",sourceUrl:video.url,assetDurationMs:durationMs},digest,subjects,ownerUserId,frameSignal) });
            observation = result.observation;
            signal.throwIfAborted();
            if (!result.frames.some((frame) => frame.predictions.length) && !observation) throw new Error("视觉分析未取得结果：画面分类服务不可用，未将此视频标记为已分析。");
            const value = { video: { assetId: video.id, name: video.name, sourceUrl: video.url, durationMs, sourceStartMs:sourceRange.startMs, digest }, result, observation };
            indexed.push(value);
            if (!result.clipError) cache.current.set(video.id, { file: video.file, value, labels });
          }
        } catch (cause) {
          if (signal.aborted) break;
          failures.push(video.name + "：" + (cause instanceof Error ? cause.message : "分析失败。"));
        }
        setProgress(i + 1);
        setIssues([...failures]);
        setResult({ indexed: [...indexed], subjects, cues, targets, elapsedMs: Math.round(performance.now() - started), reused, run: started, plainLyrics, source: mode, requirement });
      }
      if (signal.aborted) setMessage("批量分析已停止，已完成的候选仍可查看。");
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "本地视频匹配失败。");
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return <section className="vision-frame-panel" aria-label="多视频匹配与排序">
    <h3>视频智能理解</h3>
    <p>{videos.filter(v => v.durationMs > 0 && v.durationMs <= LOCAL_VIDEO_SEARCH.maxDurationMs).length} 个可分析视频 · 每批最多 10 个</p>
    {videos.length > 10 && <p role="status">当前已导入 {videos.length} 个视频。请保留最多 10 个后再分析。</p>}
    {song && !result?.targets && <SongRangeSummary song={song} />}
    <p aria-label="当前主视频轨">{timelineClips.length ? "当前主视频轨：" + timelineClips.map((clip) => clip.name).join(" → ") : "当前主视频轨为空 · 审核后可自动入轨"}</p>
    <label>匹配依据 <select value={mode} disabled={busy} onChange={(event) => {
      setSource(event.target.value as MatchSource); setMessage(""); onInvalidate();
    }}><option value="actions">已有字幕 · 匹配歌词动作</option><option value="lyrics">普通歌词 · 按顺序匹配</option><option value="srt">已核对 SRT · 整段匹配</option><option value="request">自然语言顺序</option></select></label>
    {mode === "request" && <label>多视频排序要求 <textarea rows={2} value={requirement} maxLength={MAX_LYRIC_CHARS} disabled={busy}
      placeholder="例如：先展示杯子，再展示笔记"
      onChange={(event) => { setRequirement(event.target.value); setMessage(""); onInvalidate(); }} /></label>}
    {mode === "actions" && <p>使用当前 {captions.length} 条字幕。逐句时间以已核对的时间码为准。</p>}
    {mode === "lyrics" && <p>{lyrics.trim() ? "已填写普通歌词，按顺序推荐画面。演唱时间尚未核对。" : <button type="button" className="flow-link" onClick={onEditLyrics}>填写普通歌词</button>}</p>}
    {mode === "srt" && <p>读取当前 SRT 原时间码。歌曲时长：{songDurationMs === undefined ? "尚未绑定一首独立歌曲" : songDurationMs + " ms"}。</p>}
    <label><input type="checkbox" checked={visionConsent} disabled={busy} onChange={event=>setVisionConsent(event.target.checked)} /> 同意将每个视频的两张取样画面与歌词目标发送给豆包进行视觉分析，可能消耗已连接服务的余额；不会自动重试。</label>
    <button type="button" className="flow-primary" disabled={busy || !visionConsent || !ownerUserId || !videos.length || videos.length > 10 || (mode === "request" && !requirement.trim())
      || (mode === "lyrics" && !lyrics.trim()) || ((mode === "actions" || mode === "srt") && !captions.length)} onClick={() => void search()}>
      {busy ? "正在分析视频…" : "分析画面并匹配歌词"}
    </button>
    {busy && <><p role="status">已处理 {progress}/{videos.length}</p><button type="button" className="flow-secondary" onClick={() => active.current?.abort()}>取消剩余分析</button></>}
    {!matchingSource && <p role="status">正在查看上一来源的结果。可切回原来源，或分析当前来源。</p>}
    {!currentCues && <p role="status">歌词内容或时间码已变化，请重新匹配。</p>}
    {issues.length > 0 && <ul>{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
    {result && <>
      <p role="status" data-elapsed-ms={result.elapsedMs} data-reused={result.reused}
        data-frame-bytes={result.indexed.reduce((total, video) => total + video.result.requestBytes, 0)}>
        已分析 {result.indexed.length} 个视频{!result.targets && " · " + rows.filter((row) => row.status === "matched").length + " / " + rows.length + " 个明确目标"}</p>
      {result.targets ? <LyricActionResults key={result.run + ":" + (song?.revision ?? "")} targets={result.targets} indexed={result.indexed} ownerUserId={ownerUserId}
        song={song} busy={busy} stale={!currentCues || !matchingSource} onInvalidate={onInvalidate} onAddMedia={onAddMedia}
        onPlan={(coverage) => {
          try { setMessage(onPlan(coverage.selections, coverage.mode === "timed" ? "按已核对的演唱时段安排画面" : "按歌词顺序安排画面", undefined, undefined, coverage)); return true; }
          catch (error) { setMessage(error instanceof Error ? error.message : "无法生成歌词同步方案。"); return false; }
        }} /> : <><details className="advanced-settings"><summary>逐条画面候选</summary><ol>{order.map((i, index) => { const row = rows[i]; return <li key={i}>
        <strong>{row.subject}</strong>
        {result.cues?.[i] && <p>原歌词时间 {result.cues[i].startMs}–{result.cues[i].endMs} ms · 需要 {result.cues[i].endMs - result.cues[i].startMs} ms</p>}
        {row.status === "unmatched" && <p>没有找到足够支持的候选。可以手动确认素材。</p>}
        <>
          {row.status === "ambiguous" && <p>多个视频证据接近，无法确定顺序。请补充能区分它们的画面特征。</p>}
          {result.indexed.length > 1 && <label>选择「{row.subject}」的素材 <select disabled={busy} value={choices[i] ?? ""}
            onChange={(event) => { setChoices({ ...choices, [i]: event.target.value }); setMessage(""); onInvalidate(); }}>
            <option value="">请选择或使用明确推荐</option>
            {result.indexed.map(({ video }) => <option key={video.assetId} value={video.assetId}>{video.name}</option>)}
          </select></label>}
          {(choices[i] ? (resolved[index] ? [resolved[index]!] : []) : row.choices.slice(0, row.status === "ambiguous" ? 3 : 1)).map(({ video, hit }) => {
            const timeline = timelineClips.filter((clip) => clip.assetId === video.assetId);
            const clip = timeline.length === 1 ? timeline[0] : undefined;
            return <div key={video.assetId}>
            <p>{video.name} · 源取样 {hit.sourceTimeMs} ms · {hit.source === "LIVE_UPSTREAM" ? "已保存的真实观察" : hit.source === "USER_CONFIRMED" ? "用户确认的素材" : "本站 CLIP 相对匹配"}
              {hit.cosineSimilarity !== undefined && " · 相似度 " + hit.cosineSimilarity.toFixed(3)}</p>
            <p>{clip
              ? "当前时间线片段 " + (clip.timelineEndMs - clip.timelineStartMs) + " ms · 源范围 " + clip.sourceInMs + "–" + clip.sourceOutMs + " ms"
              : "未入轨 · 原长与建议使用时长 " + video.durationMs + " ms"}</p>
            {hit.previewImage && <img className="vision-match-image" src={hit.previewImage} alt={video.name + " 候选画面"} width={160} />}
            <p>{hit.description ?? (hit.source === "USER_CONFIRMED" ? "此对应关系由用户确认。" : "画面与目标的相对匹配较高，请确认具体内容。")}{hit.uncertainty && ` 不确定性：${hit.uncertainty}`}</p>
          </div>; })}
        </>
        {rows.length > 1 && !result.cues && <button className="flow-secondary" type="button" disabled={busy || index === 0} onClick={() => {
          const next = [...order]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; setEditedOrder(next); onInvalidate();
        }}>上移「{row.subject}」</button>}
      </li>; })}</ol></details>
      {distinct ? <button type="button" className="flow-secondary" onClick={() => {
        try { setMessage(onPlan(resolved.filter((item): item is MatchedVideoHit => item !== undefined),
          (mode === "request" ? requirement : result.subjects.join(" → ")), result.cues?.map((cue) => cue.id))); }
        catch (error) { setMessage(error instanceof Error ? error.message : "当前时间线无法生成排序建议。"); }
      }}>生成待审核时间线方案</button> : currentCues && result.indexed.length === videos.length && rows.length >= 1 && !busy &&
        resolved.every((item) => item !== undefined) && <p>整段排序需要每个目标对应不同视频。请核对目标，或使用歌词动作定位处理同一视频。</p>}</>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}
