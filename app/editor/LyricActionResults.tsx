"use client";

import { useMemo, useRef, useState } from "react";
import { fitsLyricWindow, rankLyricWindows, type LyricClipSelection } from "../editor-lyric-windows";
import { planLyricsSpeeds, validReviewedSourceRange, type SpeedFillMode, type LyricsCoverageRequest } from "../editor-lyrics-coverage";
import type { SelectedLyricSong } from "../editor-song-range";
import { SongRangeSummary } from "./SongRangePreview";
import { PlanEvidencePanel } from "../editor-plan-evidence-panel";
import type { IndexedVideo } from "../editor-multi-video-match";
import type { LyricActionTarget } from "../editor-lyric-actions";

export function LyricActionResults({ targets, indexed, ownerUserId, song, busy, stale, onPlan, onInvalidate: invalidateParent, onAddMedia }: {
  targets: readonly LyricActionTarget[]; indexed: readonly IndexedVideo[]; ownerUserId?: string;
  song?: SelectedLyricSong; busy: boolean; stale: boolean;
  onPlan: (request: LyricsCoverageRequest) => boolean; onInvalidate: () => void; onAddMedia: () => void;
}) {
  const [selections, setSelections] = useState<Record<string, { windowId: string; startMs: number; endMs: number; checked: boolean }>>({});
  const [timingVerified, setTimingVerified] = useState(false);
  const [orderOnly, setOrderOnly] = useState(false);
  const [fill, setFill] = useState<LyricsCoverageRequest["fill"]>("off");
  const [excluded, setExcluded] = useState<string[]>([]);
  const [speedEnabled, setSpeedEnabled] = useState(false);
  const [speedMode, setSpeedMode] = useState<Exclude<SpeedFillMode, "off">>("video");
  const [allowSongSpeed, setAllowSongSpeed] = useState(false);
  const [allowSlowerVideo, setAllowSlowerVideo] = useState(false);
  const [allowTailSpeedAdjustment, setAllowTailSpeedAdjustment] = useState(false);
  const [reuse, setReuse] = useState<string[]>([]);
  const [draftOpen, setDraftOpen] = useState(false);
  const [reviewDecision, setReviewDecision] = useState<"accepted" | "rejected">();
  const [compileBlocked, setCompileBlocked] = useState(false);
  const editing = useRef<HTMLDetailsElement>(null);
  const fillSettings = useRef<HTMLDetailsElement>(null);
  const onInvalidate = () => { setReviewDecision(undefined); setCompileBlocked(false); invalidateParent(); };
  const rows = useMemo(() => targets.map((target) => ({ target, candidates: rankLyricWindows(target, indexed, ownerUserId) })),
    [targets, indexed, ownerUserId]);
  const knownCues = [...new Map(targets.flatMap(({ cue }) => cue ? [[cue.id, cue] as const] : [])).values()];
  const hasTrustedTiming = !!song && knownCues.length > 0;
  const timingAlreadyReviewed = knownCues.length > 0 && knownCues.every((cue) => cue.provenance === "REVIEWED_LYRIC");
  const mode = hasTrustedTiming && !orderOnly ? "timed" : "order";
  const selected = rows.flatMap(({ target, candidates }) => {
    const choice = selections[target.id];
    const candidate = candidates.find((item) => item.id === choice?.windowId);
    if (!candidate || !choice?.checked) return [];
    const item: LyricClipSelection = { ...candidate, target, sourceInMs: choice.startMs, sourceOutMs: choice.endMs, rangeReviewed: true };
    return (mode === "timed" ? fitsLyricWindow(item) && validReviewedSourceRange(item) : validReviewedSourceRange(item)) ? [item] : [];
  });
  const library = indexed.map(({ video }) => video);
  const request: LyricsCoverageRequest = { selections: selected, library, targets, mode, fill, excludedFillAssetIds: excluded, approvedReuseAssetIds: reuse, speedFill: speedEnabled ? speedMode : "off",
    allowSongSpeed, allowSlowerVideo, allowTailSpeedAdjustment, songTimingReviewed: timingAlreadyReviewed || timingVerified };
  const invalidRange = Object.entries(selections).some(([id, choice]) => choice.checked && !selected.some(({ target }) => target.id === id));
  let preview;
  let problem;
  if (song && library.length && !stale && !busy) {
    try { preview = planLyricsSpeeds(request, song.durationMs); }
    catch (error) {
      problem = error instanceof Error ? error.message : "无法核验方案。";
      if (selected.length) preview = planLyricsSpeeds({ ...request, selections: [] }, song.durationMs);
    }
  }
  const canPlan = !!preview && !preview.gaps.length && !invalidRange && !problem && !preview.speedBlocker;
  const gapMs = preview?.gaps.reduce((sum, range) => sum + range.endMs - range.startMs, 0) ?? 0;
  const unconfirmedCount = rows.filter(({target, candidates}) => candidates.length && !selected.some((item) => item.target.id === target.id)).length;
  return <section aria-label="歌词动作候选">
    <p role="status">提取 {targets.filter((target) => target.actionConcept).length} 个动作或场景 · 有视觉候选 {rows.filter((row) => row.candidates.length).length}
      {" · 证据不足 "}{rows.filter((row) => !row.candidates.length).length}{" · 有歌词时间码的歌词段 "}{knownCues.length}</p>
    {song && <SongRangeSummary song={song} />}
    {hasTrustedTiming && timingAlreadyReviewed ? <p>已使用「声音与字幕」确认的歌词时间。</p> : hasTrustedTiming ? <label><input type="checkbox" checked={timingVerified && !stale} disabled={stale || busy}
      onChange={(event) => { setTimingVerified(event.target.checked); onInvalidate(); }} /> 我已试听并核对本次字幕对应实际演唱区间</label>
      : <p>可展开上方的普通歌词校准。</p>}
    {hasTrustedTiming && !timingAlreadyReviewed && <p>规划使用已有字幕时间码；其原始来源和待核对状态保持不变。</p>}
    {hasTrustedTiming && <label><input type="checkbox" checked={orderOnly} onChange={(event) => { setOrderOnly(event.target.checked); onInvalidate(); }} /> 只按歌词顺序规划</label>}
    {mode === "order" && <p>当前按照歌词顺序规划画面，尚未验证每个动作与实际演唱秒数同步。</p>}
    {!song && <p>请在「声音与字幕」确认独立歌曲选区。</p>}
    {!library.length && !busy && <p role="status">视觉分析尚未成功，暂无可用于规划的视频。请查看上方分析错误。</p>}
    {song && library.length > 0 && <details className="advanced-settings" ref={fillSettings}><summary>调整补足方式</summary><label><input type="checkbox" checked={fill !== "off"} disabled={stale || busy}
      onChange={(event) => { setFill(event.target.checked ? "continue" : "off"); onInvalidate(); }} /> 自动补足未匹配时段</label>
      {fill !== "off" && <><label>普通镜头补足方式 <select value={fill} onChange={(event) => { setFill(event.target.value === "unused" ? "unused" : "continue"); onInvalidate(); }}>
        <option value="continue">优先延续当前镜头，再按素材顺序</option><option value="unused">优先使用尚未采用的素材</option>
      </select></label>
        <details><summary>选择可用于补足的素材</summary>
          {library.map((video) => <label key={video.assetId}><input type="checkbox" checked={!excluded.includes(video.assetId)} disabled={busy || stale}
            onChange={(event) => { setExcluded(event.target.checked ? excluded.filter((id) => id !== video.assetId) : [...excluded, video.assetId]); onInvalidate(); }} /> {video.name}</label>)}
        </details></>}
    <fieldset>
      <legend>智能调整倍速补足时长</legend>
      <label><input type="checkbox" checked={speedEnabled} disabled={stale || busy} onChange={(event) => {
        setSpeedEnabled(event.target.checked); if (!event.target.checked) { setAllowSongSpeed(false); setAllowTailSpeedAdjustment(false); } onInvalidate();
      }} /> 计算倍速补足方案</label>
      {speedEnabled && <>
        <label>补足方案 <select value={speedMode} onChange={(event) => { setSpeedMode(event.target.value as typeof speedMode); setAllowTailSpeedAdjustment(false); onInvalidate(); }}>
          <option value="video">优先调整视频倍速</option>
          <option value="song">调整歌曲倍速</option>
          <option value="combined">视频与歌曲联合微调</option>
        </select></label>
        {speedMode !== "song" && <label><input type="checkbox" checked={allowSlowerVideo} onChange={(event) => {
          setAllowSlowerVideo(event.target.checked); onInvalidate();
        }} /> 允许普通镜头慢放至 0.75×（通常最低 0.80×，较慢的动作可能显得拖沓）</label>}
        {speedMode !== "video" && <label><input type="checkbox" checked={allowSongSpeed} onChange={(event) => {
          setAllowSongSpeed(event.target.checked); onInvalidate();
        }} /> 本次允许歌曲最高 1.05× 加速并保调导出（可能听到处理痕迹）</label>}
        <ul aria-label="倍速方案对比">{(["video","song","combined"] as const).map((option) => {
          try {
            const plan = planLyricsSpeeds({ ...request, speedFill: option }, song.durationMs);
            const gap = plan.gaps.reduce((total, item) => total + item.endMs - item.startMs, 0);
            return <li key={option}>{option === "video" ? "视频" : option === "song" ? "歌曲" : "联合"} ·
              画面 {plan.originalVideoMs} ms · 歌曲 {plan.originalSongMs} ms → {plan.durationMs} ms ·
              歌曲 1× → {plan.songRate.toFixed(4)}× · 缺口 {gap} ms{plan.speedBlocker && " · " + plan.speedBlocker}</li>;
          } catch (error) { return <li key={option}>{error instanceof Error ? error.message : "倍速规划失败，请检查输入。"}</li>; }
        })}</ul>
      </>}
    </fieldset>
    {preview?.tailAdjustment?.available && <label><input type="checkbox" checked={allowTailSpeedAdjustment} onChange={(event) => {
      setAllowTailSpeedAdjustment(event.target.checked); onInvalidate();
    }} /> 允许微调现有普通镜头补齐尾部 {preview.tailAdjustment.gapMs} ms（最低 0.78×）</label>}
    {preview?.tailAdjustment?.reason && <p role="status">{preview.tailAdjustment.reason}</p>}</details>}
    {problem && <p role="status">{problem}</p>}
    {preview && <p role="status">目标长度 {preview.durationMs} ms · 语义镜头 {preview.clips.filter((clip) => clip.semantic).length} · 普通补足 {preview.clips.filter((clip) => !clip.semantic).length} · 未匹配目标 {preview.unmatched.length} · 剩余缺口 {gapMs} ms</p>}
    {preview?.gaps.map((gap) => <p key={gap.startMs}>待补画面区间 {gap.startMs}–{gap.endMs} ms。可补充素材或缩短选区。</p>)}
    {unconfirmedCount > 0 && <p>{unconfirmedCount} 个有候选的目标尚未确认，仍可查看当前方案。</p>}
    <button type="button" className="flow-primary" disabled={busy || stale || !preview} onClick={() => {
      if (canPlan && onPlan(request)) { setDraftOpen(false); return; }
      setCompileBlocked(canPlan);
      setDraftOpen(true);
      setReviewDecision(undefined);
    }}>生成待审核剪辑方案</button>
    {draftOpen && preview && song && <PlanEvidencePanel evidence={null} coverageDraft={{
      plan: preview, mode, song, decision: reviewDecision,
      blockers: [...(gapMs ? [`仍缺 ${gapMs} ms。允许补足的素材还有 ${preview.remainingUnusedMs} ms 未用；过短范围或镜头数量上限可能限制补足。`] : []),
        ...(gapMs && fill === "off" ? ["尚未开启普通镜头补足。可在「调整补足方式」选择可用素材。"] : []),
        ...(gapMs && !speedEnabled ? ["尚未计算倍速补足方案。可开启计算并查看视频、歌曲和联合方案。"] : []),
        ...(preview.tailAdjustment?.available && !preview.tailAdjustment.applied ? [`普通镜头已达到 0.80×。若接受最低 0.78×，请在「调整补足方式」授权尾部微调 ${preview.tailAdjustment.gapMs} ms。`] : []),
        ...(preview.speedBlocker ? [preview.speedBlocker] : []), ...(invalidRange ? ["有已勾选的镜头范围需要修正。"] : []), ...(problem ? [problem] : []),
        ...(compileBlocked ? ["当前工程的执行校验未通过。请查看本模块的错误说明。"] : [])],
      onAccept: () => setReviewDecision("accepted"), onReject: () => setReviewDecision("rejected"),
      onEditFill: gapMs || preview.speedBlocker ? () => {
        const settings = fillSettings.current;
        if (!settings) return;
        settings.open = true;
        settings.querySelector("summary")?.focus();
        settings.scrollIntoView({ block: "nearest" });
      } : undefined,
      onModify: () => { setReviewDecision(undefined); if (editing.current) { editing.current.open = true; editing.current.focus(); } }, onAddMedia,
    }}>
      {fill !== "off" && (gapMs > 0 || reuse.length > 0) && <details><summary>允许指定素材复用一次</summary>
        <p>先使用未用画面。勾选只允许对应普通补足镜头复用一次，需要重新生成并审核执行方案。</p>
        {library.filter((video) => !excluded.includes(video.assetId)).map((video) =>
          <label key={video.assetId}><input type="checkbox" checked={reuse.includes(video.assetId)}
            onChange={(event) => { setReuse(event.target.checked ? [...reuse, video.assetId] : reuse.filter((id) => id !== video.assetId)); onInvalidate(); }}
          />允许 {video.name} 复用一次</label>)}
      </details>}
    </PlanEvidencePanel>}
    <details className="advanced-settings" id="lyric-coverage-edit" ref={editing} tabIndex={-1} aria-label="修改歌词镜头候选"><summary>逐条歌词候选</summary><ol>{rows.map(({ target, candidates }) => {
      const choice = selections[target.id];
      const candidate = candidates.find((item) => item.id === choice?.windowId);
      const length = mode === "timed" && target.cue ? target.cue.endMs - target.cue.startMs : 0;
      const displayed = candidate ? [candidate] : candidates.slice(0, 2);
      return <li key={target.id}>
        <strong>{target.actionConcept ?? "暂无可验证动作"}</strong>
        <p>原歌词：{target.lyricText}{target.cue && " · 成片 " + target.songStartMs + "–" + target.songEndMs + " ms（整句）"}
          {target.cue?.lyricSourceStartMs !== undefined && " · 歌曲源时间 " + target.cue.lyricSourceStartMs + "–" + target.cue.lyricSourceEndMs + " ms"}</p>
        {!candidates.length && <p>证据不足，保留空缺候选。</p>}
        {candidates.length > 0 && <label>选择「{target.actionConcept}」的局部镜头 <select value={choice?.windowId ?? ""} disabled={busy || stale}
          onChange={(event) => {
            const window = candidates.find(({ id }) => id === event.target.value);
            const span = length || (window ? Math.min(3000, window.windowOutMs - window.windowInMs) : 0);
            const startMs = window ? Math.max(window.windowInMs, Math.min(window.hit.sourceTimeMs - Math.floor(span / 2), window.windowOutMs - span)) : 0;
            setSelections({ ...selections, [target.id]: { windowId: event.target.value, startMs, endMs: startMs + span, checked: false } });
            onInvalidate();
          }}>
          <option value="">未确认，可保留空缺</option>
          {candidates.map(({ id, video, windowInMs, windowOutMs }) =>
            <option key={id} value={id}>{video.name} · {windowInMs}–{windowOutMs} ms</option>)}
        </select></label>}
        {displayed.map((window) => <div key={window.id}>
          <p>{window.video.name} · 源候选 {window.windowInMs}–{window.windowOutMs} ms · 取样 {window.hit.sourceTimeMs} ms</p>
          <p>{window.hit.source === "LIVE_UPSTREAM" ? "已保存的真实观察" : "本地 CLIP 取样候选"}
            {" · "}{window.boundary === "visual-change" ? "参考视觉变化区间" : "参考取样邻域"}
            {" · "}{1 + window.extraFrameIds.length} 个支持取样 · 动作持续时间需核对</p>
          {window.hit.description && <p>{window.hit.description}{window.hit.uncertainty && " · " + window.hit.uncertainty}</p>}
          {window.hit.previewImage && <img className="vision-match-image" src={window.hit.previewImage} alt={target.actionConcept + "候选取样"} width={160} />}
        </div>)}
        {candidate && choice && <>
          <video aria-label={target.actionConcept + "源片段试听"} controls preload="none" width={260}
            src={candidate.video.sourceUrl + "#t=" + candidate.windowInMs / 1000 + "," + candidate.windowOutMs / 1000} />
          <>
            <label>源起点 ms <input type="number" min={candidate.windowInMs} max={candidate.windowOutMs} value={Number.isFinite(choice.startMs) ? choice.startMs : ""}
              onChange={(event) => { setSelections({ ...selections, [target.id]: { ...choice, startMs: event.target.valueAsNumber, checked: false } }); onInvalidate(); }} /></label>
            <label>源终点 ms <input type="number" min={candidate.windowInMs} max={candidate.windowOutMs} value={Number.isFinite(choice.endMs) ? choice.endMs : ""}
              onChange={(event) => { setSelections({ ...selections, [target.id]: { ...choice, endMs: event.target.valueAsNumber, checked: false } }); onInvalidate(); }} /></label>
            <label><input type="checkbox" checked={choice.checked} onChange={(event) => {
              setSelections({ ...selections, [target.id]: { ...choice, checked: event.target.checked } }); onInvalidate();
            }} /> {mode === "timed" ? "我已播放并核对这一源范围与整句演唱区间" : "我已核对这一源范围"}</label>
            {choice.checked && !selected.some((item) => item.target.id === target.id) && <p>{mode === "timed" ? "源范围需包含证据取样，且长度与已核对的整句区间相同。没有可靠歌词时间的镜头可在顺序模式使用。" : "源范围需包含证据取样，并位于候选范围内。"}</p>}
          </>
        </>}
      </li>;
    })}</ol></details>
  </section>;
}
