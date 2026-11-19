import { createElement as h, type ReactNode } from "react";
import type { planLyricsSpeeds } from "./editor-lyrics-coverage.ts";
import type { SelectedLyricSong } from "./editor-song-range.ts";
import type { PlanEvidence, PlanEvidenceEntry } from "./editor-plan-evidence.ts";
import {
  safeModificationCandidates,
  type HumanReviewDecision,
  type HumanReviewState,
} from "./editor-proposal-review.ts";
import type { EditorProposalBundle } from "./editor-proposal-orchestrator.ts";
import { currentVisualBoundaryEvidence, type VisualBoundaryEvidence } from "./editor-visual-boundary-evidence.ts";
import type { VisualReviewAnalysis } from "./editor-visual-review-analysis.ts";
import { candidateClearsMatchingThresholds } from "./editor-multimodal-matching.ts";
import { EditorEvaluationPanel } from "./editor-evaluation-panel.ts";
import type { EditorEvaluationReport } from "./editor-evaluator.ts";
import { EditorRepairPanel } from "./editor-repair-panel.ts";
import type {
  ClosedLoopRepairResult,
  RepairProposalBundle,
  RepairReviewDecision,
  RepairReviewState,
} from "./editor-repair.ts";
import { ConstraintNegotiationPanel } from "./editor-constraint-negotiation-panel.ts";
import type { ConstraintFeasibilityReportV1 } from "./editor-constraint-feasibility.ts";
import type {
  ConstraintResolutionChoice,
  ConstraintResolutionV1,
  NegotiationStateV1,
} from "./editor-constraint-negotiation.ts";

const STATUS_LABEL: Record<PlanEvidenceEntry["status"], string> = {
  PENDING_REVIEW: "等待审核",
  APPLIED: "已执行（已应用）",
  NO_OP: "未改变",
  FAILED: "执行失败",
  NOT_EXECUTED: "未执行（用户拒绝）",
  UNRESOLVED: "没有找到足够可信的素材",
};

const REVIEW_LABEL = {
  PENDING: "待审核",
  ACCEPTED: "已接受",
  REJECTED: "已拒绝",
  MODIFIED: "已修改",
} as const;

import type { FrameVisionEvidence } from "./editor/FrameVisionPanel";
import { frameObservationSourceLabel } from "../supabase/functions/_shared/ai-tasks/frame-vision-contract.ts";

export type PlanEvidencePanelProps = Readonly<{
  evidence: PlanEvidence | null;
  children?: ReactNode;
  coverageDraft?: { plan: ReturnType<typeof planLyricsSpeeds>; mode: "timed" | "order"; song: SelectedLyricSong;
    blockers: readonly string[]; decision?: "accepted" | "rejected"; onAccept: () => void; onReject: () => void;
    onModify: () => void; onAddMedia: () => void; onEditFill?: () => void };
  frameVisionEvidence?: FrameVisionEvidence | null;
  proposal?: EditorProposalBundle | null;
  review?: HumanReviewState | null;
  onReviewDecision?: (decision: HumanReviewDecision) => void;
  onExecuteReviewed?: () => void;
  onEditCoverage?: () => void;
  executionBusy?: boolean;
  staleMessage?: string | null;
  evaluation?: EditorEvaluationReport | null;
  repairProposal?: RepairProposalBundle | null;
  repairReview?: RepairReviewState | null;
  repairResult?: ClosedLoopRepairResult | null;
  repairExecutionBusy?: boolean;
  onRepairReviewDecision?: (decision: RepairReviewDecision) => void;
  onExecuteReviewedRepair?: () => void;
  negotiationState?: NegotiationStateV1 | null;
  negotiationReport?: ConstraintFeasibilityReportV1 | null;
  constraintResolution?: ConstraintResolutionV1 | null;
  onSelectConstraintResolution?: (choice: ConstraintResolutionChoice) => void;
  onGenerateResolvedProposal?: () => void;
  showDetailedScores?: boolean;
  visualRevisions?: ReadonlyMap<string, string>;
  visualFrames?: ReadonlyMap<string, VisualReviewAnalysis>;
}>;

function score(label: string, value: number) {
  return h("span", { key: label, className: "plan-evidence-score" }, `${label} ${Math.round(value * 100)}/100`);
}

function assetName(proposal: EditorProposalBundle | null | undefined, assetId: string | undefined): string {
  if (!assetId) return "未选择素材";
  return proposal?.trustedPreExecutionProject.assets.find((asset) => asset.id === assetId)?.name
    ?? proposal?.semanticReorder?.matches.find(({ video }) => video.assetId === assetId)?.video.name
    ?? (proposal?.semanticReorder?.song?.audioId === assetId ? proposal.semanticReorder.song.name : assetId);
}

const coverageLabel = {
  sampled: "已有取样，取样间仍可能漏检",
  "coverage-incomplete": "采样覆盖不足",
  unavailable: "画面检测不可用",
  stale: "视觉证据已过期或无法核对",
} as const;

function visualBoundaryDetails(
  evidence: VisualBoundaryEvidence,
  name: string,
  frames: VisualReviewAnalysis["frames"],
  unresolved: boolean,
) {
  const { coverage, boundaries, clip } = evidence;
  const rangeLabel = (start: number, end: number) => `${start}–${end} ms`;
  const frameImage = (frame: VisualReviewAnalysis["frames"][number]) =>
    /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(frame.image) && frame.image.length <= 128_000
      ? h("img", { src: frame.image, alt: `源视频取样 ${frame.sourceTimeMs} ms`, width: 96, loading: "lazy" }) : null;
  return h("section", { key: evidence.assetId, className: "plan-evidence-visual", "aria-label": `视觉证据 ${name}` },
    h("h4", null, `视觉证据 · ${name}`),
    h("p", null, `来源为源视频画面差异检测 · ${evidence.analysisVersion} · ${rangeLabel(evidence.sourceRange.startMs, evidence.sourceRange.endMs)}`),
    h("p", { role: "note" }, coverageLabel[coverage.status], `，实际取样 ${coverage.sampledTimesMs.length} 次，`,
      coverage.status === "stale" || coverage.status === "unavailable" ? "预算状态不可用。" : coverage.budgetReached ? "采样预算已耗尽。" : "采样预算未耗尽。"),
    h("p", null, "模型判断可能出错。源时间来自浏览器取样，边界区间存在误差。"),
    h("p", null, unresolved
      ? "现有证据不足以支持可执行建议。"
      : "剪辑建议由独立素材匹配支持，视觉边界仅供核对，当前没有独立验证的切点。"),
    ...coverage.reasons.map((message, index) => h("p", { key: `reason-${index}` }, message)),
    ...coverage.gaps.map((gap, index) => h("p", { key: `gap-${index}` },
      `未解决区间 ${rangeLabel(gap.startMs, gap.endMs)}。 ${gap.reason}`)),
    ...boundaries.map((boundary, index) => h("div", { key: `boundary-${index}` },
      h("p", null, `${boundary.status === "inferred" ? "推测边界" : "待确认候选"} · ${rangeLabel(boundary.range.startMs, boundary.range.endMs)} · 不确定范围 ${boundary.uncertaintyMs} ms · 未验证`),
      h("p", null, `前后源画面取样 ${boundary.before.sourceTimeMs} / ${boundary.after.sourceTimeMs} ms，综合差异 ${boundary.metrics.combinedDistance.toFixed(3)}。`),
      h("p", null, boundary.reason))),
    !boundaries.length && coverage.status === "sampled" ? h("p", null, "当前取样未定位变化区间。") : null,
    h("div", { "aria-label": "画面差异检测取样" }, ...frames.filter((frame) => frame.source === "detector").map((frame) =>
      h("figure", { key: frame.requestedTimeMs }, frameImage(frame), h("figcaption", null, `源时间 ${frame.sourceTimeMs} ms`)))),
    !frames.length ? h("p", null, "当前会话没有可显示的取样画面。") : null,
    h("p", null, clip.status === "available" ? "CLIP 标签分数只表示当前标签集合中的相对排序。" : "CLIP 语义证据不可用。", clip.reason ? ` ${clip.reason}` : ""),
    ...clip.frames.map((frame) => {
      const preview = frames.find((row) => row.source === "clip" && row.sourceTimeMs === frame.sourceTimeMs);
      const [first, second] = frame.predictions;
      return h("figure", { key: `clip-${frame.sourceTimeMs}` }, preview ? frameImage(preview) : null,
        h("figcaption", null, `CLIP 源时间 ${frame.sourceTimeMs} ms · `,
          frame.predictions.map((p) => `${p.label} ${p.score.toFixed(3)}`).join(" / "),
          second && first.score - second.score < 0.15 ? " · 标签接近，语义有歧义" : ""));
    }));
}

export function PlanEvidencePanel({
  evidence,
  coverageDraft,
  children,
  frameVisionEvidence,
  proposal = null,
  review = null,
  onReviewDecision,
  onExecuteReviewed,
  onEditCoverage,
  executionBusy = false,
  staleMessage = null,
  evaluation = null,
  repairProposal = null,
  repairReview = null,
  repairResult = null,
  repairExecutionBusy = false,
  onRepairReviewDecision,
  onExecuteReviewedRepair,
  negotiationState = null,
  negotiationReport = null,
  constraintResolution = null,
  onSelectConstraintResolution,
  onGenerateResolvedProposal,
  showDetailedScores = true,
  visualRevisions,
  visualFrames,
}: PlanEvidencePanelProps) {
  if (coverageDraft) {
    const { plan, mode, song, blockers, decision, onAccept, onReject, onModify, onAddMedia, onEditFill } = coverageDraft;
    return h("section", { className: "plan-evidence-panel", "aria-label": "待审核部分时间线方案" },
      h("header", null, h("strong", null, "候选时间线 · 待解决执行条件")),
      h("p", null, `歌曲源区间 ${song.sourceInMs}–${song.sourceOutMs} ms · 目标 ${plan.durationMs} ms`),
      plan.speedMode !== "off" ? h("p", null, `画面原长 ${plan.originalVideoMs} ms · 歌曲原长 ${plan.originalSongMs} ms · 目标 ${plan.durationMs} ms · 歌曲 1× → ${plan.songRate.toFixed(4)}×`) : null,
      mode === "order" ? h("p", null, "当前按歌词顺序规划，演唱时间同步尚未验证。") : null,
      h("ul", null, ...blockers.map((reason) => h("li", { key: reason }, reason))),
      h("ol", null, ...plan.clips.map((clip) => h("li", { key: clip.startMs },
        `${clip.startMs}–${clip.endMs} ms · ${clip.video.name} · ${clip.semantic ? "语义镜头" : clip.reused ? "普通补足（允许复用）" : "普通补足"} · 源 ${clip.sourceInMs}–${clip.sourceOutMs} ms`,
        clip.playbackRate ? h("p", null, `视频 1× → ${clip.playbackRate.toFixed(4)}×`) : null,
        h("video", { src: clip.video.sourceUrl + "#t=" + clip.sourceInMs / 1000 + "," + clip.sourceOutMs / 1000,
          controls: true, preload: "none", width: 160, "aria-label": clip.video.name + "候选预览" })))),
      h("div", null, ...plan.gaps.map((gap) => h("p", { key: gap.startMs }, `缺口 ${gap.startMs}–${gap.endMs} ms`))),
      decision ? h("p", { role: "status" }, decision === "accepted" ? "已记录预览决定。解决上方阻断后，请重新生成并审核可执行方案。" : "已拒绝当前候选预览。") : null,
      h("button", { type: "button", className: "flow-secondary", onClick: onAccept }, "接受预览"),
      h("button", { type: "button", className: "flow-secondary", onClick: onReject }, "拒绝预览"),
      h("button", { type: "button", className: "flow-secondary", onClick: onModify }, "修改候选"),
      onEditFill ? h("button", { type: "button", className: "flow-secondary", onClick: onEditFill }, "调整补足方式") : null,
      h("button", { type: "button", className: "flow-secondary", onClick: onAddMedia }, "添加更多素材"),
      children,
      h("p", null, "补齐缺口或在「声音与字幕」调整歌曲选区后，重新点击生成待审核剪辑方案。"),
      h("button", { type: "button", className: "platform-primary-button", disabled: true }, "执行已批准修改"));
  }
  const pending = evidence?.lifecycleStatus === "PENDING_REVIEW";
  const execution = evidence?.summary.execution;
  const reviewByEntry = new Map(review?.entries.map((entry) => [entry.proposalEntryId, entry]) ?? []);
  const pendingCount = review?.entries.filter((entry) => entry.status === "PENDING").length ?? 0;
  const safeNoChange = proposal?.safeNoChangeOutcome;
  const controlsAvailable = Boolean(pending && proposal && review && (safeNoChange || onReviewDecision));
  const canExecute = Boolean(controlsAvailable && pendingCount === 0 && !executionBusy && !staleMessage);
  const rows = evidence?.entries.map((entry) => {
    const decision = reviewByEntry.get(entry.proposalEntryId);
    const selectedAssetId = decision?.status === "MODIFIED" ? decision.selectedAssetId ?? entry.selectedAssetId : entry.selectedAssetId;
    const reviewedAssetId = entry.humanReview?.selectedAssetId ?? selectedAssetId;
    // Supporting ranges belong to the original matched asset, and cannot follow a review replacement.
    const frameObservations = frameVisionEvidence && frameVisionEvidence.assetId === entry.selectedAssetId
      && selectedAssetId === entry.selectedAssetId && reviewedAssetId === entry.selectedAssetId
      ? frameVisionEvidence.observations.filter((frame) => entry.matching?.supportingSourceRanges.some((range) =>
        frame.sourceSampleTimeMs >= range.sourceStartMs && frame.sourceSampleTimeMs < range.sourceEndMs))
      : [];
    return { entry, decision, selectedAssetId, reviewedAssetId, frameObservations };
  }) ?? [];

  const split = proposal?.confirmedVisualSplit;
  const reorder = proposal?.semanticReorder;
  return h("section", { className: "plan-evidence-panel", "aria-label": "AI 剪辑说明" },
    h(ConstraintNegotiationPanel, {
      state: negotiationState,
      report: negotiationReport,
      resolution: constraintResolution,
      onSelectResolution: onSelectConstraintResolution,
      onGenerateProposal: onGenerateResolvedProposal,
    }),
    h("header", null, h("strong", null, "AI 剪辑说明"), evidence
      ? h("span", null, pending
        ? `${evidence.entries.length} 段，${pendingCount ? `${pendingCount} 条待审核` : "审核已完成"}`
        : evidence.lifecycleStatus === "REVIEWED_NO_ACTIONS"
          ? `${evidence.entries.length} 段，已审核，无执行操作`
          : `${evidence.entries.length} 段，已执行 ${execution?.appliedCount ?? 0}，未改变 ${execution?.noOpCount ?? 0}，失败 ${execution?.failedCount ?? 0}`)
      : h("span", null, "尚无可展示的结构化剪辑证据")),
    staleMessage ? h("p", { className: "plan-evidence-stale", role: "alert" }, staleMessage) : null,
    reorder?.assembly ? h("section", { "aria-label": "待审核时间线方案" },
      h("strong", null, "候选时间线"),
      h("p", null, "当前：" + (reorder.assembly.startsEmpty ? "主视频轨为空" : reorder.before.join(" → "))),
      h("p", null, "建议：" + reorder.after.join(" → ")),
      h("p", null, reorder.assembly.lyricClips
        ? "接受后仍需显式执行。可更换镜头或调整源范围，再重新审核。演唱顺序沿用已核对的时间码。"
        : "接受后仍需显式执行。可在上方更换候选或调整顺序，再重新生成并审核。"),
      reorder.assembly.coveragePlan && pending && onEditCoverage ? h("button", { type: "button", onClick: onEditCoverage }, "返回修改候选") : null,
      reorder.song ? h("p", null, (reorder.assembly.bindings.song ? "加入独立主音轨：" : "保留已入轨歌曲：")
        + reorder.song.name + " · 源音频 " + (reorder.song.range?.sourceInMs ?? 0) + "–"
        + (reorder.song.range?.sourceOutMs ?? reorder.song.durationMs) + " ms · 目标 " + (reorder.assembly.coveragePlan?.durationMs ?? reorder.song.durationMs) + " ms · "
        + (reorder.song.playbackRate && proposal?.trustedPreExecutionProject.captions.length ? "已核对字幕按歌曲倍速换算"
          : reorder.song.timing.length ? "保留已核对的原歌曲时间码" : "画面跟唱时间尚未逐句核对")) : null,
      reorder.assembly.coveragePlan && reorder.assembly.coveragePlan.speedMode !== "off" ? h("p", null,
        `画面原长 ${reorder.assembly.coveragePlan.originalVideoMs} ms · 歌曲原长 ${reorder.assembly.coveragePlan.originalSongMs} ms · 成片 ${reorder.assembly.coveragePlan.durationMs} ms · 歌曲 1× → ${reorder.assembly.coveragePlan.songRate.toFixed(4)}×`) : null,
      reorder.assembly.coveragePlan?.tailAdjustment?.applied ? h("p", null,
        `尾部已用现有普通镜头补齐 ${reorder.assembly.coveragePlan.tailAdjustment.gapMs} ms。歌曲与锁定歌词位置保持原样。`) : null,
      reorder.assembly.coveragePlan?.songRate && reorder.assembly.coveragePlan.songRate > 1 ? h("p", null, "已确认歌词将换算到调速后的时间。歌曲使用保调处理，可能听到处理痕迹。") : null,
      reorder.assembly.coveragePlan ? h("p", null, "语义镜头 "
        + reorder.assembly.coveragePlan.clips.filter((item) => item.semantic).length + " · 普通补足镜头 "
        + reorder.assembly.coveragePlan.clips.filter((item) => !item.semantic).length + " · 剩余缺口 "
        + reorder.assembly.coveragePlan.gaps.length + " · 未匹配目标 " + reorder.assembly.coveragePlan.unmatched.length) : null,
      reorder.assembly.coveragePlan?.unmatched.length ? h("p", null, "未匹配：" + [...new Set(reorder.assembly.coveragePlan.unmatched.map((item) => item.actionConcept ?? item.lyricText))].join("、")) : null,
      h("ol", null, ...reorder.assembly.preview.map((clip, index) => {
        const coverage = reorder.assembly?.coveragePlan?.clips[index];
        const lyric = coverage?.semantic ?? reorder.assembly?.lyricClips?.[index];
        const match = lyric ?? (!coverage ? reorder.matches.find(({ video }) => video.assetId === clip.assetId) : undefined);
        return h("li", { key: clip.assetId + ":" + clip.startMs }, clip.name + " · " + (clip.alreadyOnTrack ? "已入轨" : "待插入")
          + " · " + clip.startMs + "–" + clip.endMs + " ms · 原长 " + clip.sourceDurationMs + " ms"
          + " · 使用 " + (clip.endMs - clip.startMs) + " ms" + (coverage ? coverage.semantic ? " · 语义镜头" : coverage.reused ? " · 普通补足镜头（复用一次）" : " · 普通补足镜头" : "") + (match ? " · " + match.hit.subject : ""),
          coverage?.playbackRate ? h("p", null, `视频 1× → ${coverage.playbackRate.toFixed(4)}×`) : null,
          coverage && !lyric ? h("p", null, "源 " + coverage.sourceInMs + "–" + coverage.sourceOutMs + " ms · 可用原素材范围。") : null,
          lyric ? h("p", null, lyric.target.lyricText + " · 源 " + lyric.sourceInMs + "–" + lyric.sourceOutMs
            + " ms · 取样 " + lyric.hit.sourceTimeMs + " ms · 人工核对的范围 · "
            + (lyric.hit.source === "LIVE_UPSTREAM" ? "真实已保存观察" : "本地视觉取样")) : null,
          lyric?.hit.previewImage ? h("img", { src: lyric.hit.previewImage, alt: lyric.target.actionConcept + "取样", width: 120 }) : null);
      }))) : null,
    frameVisionEvidence?.observations.length && !rows.some((row) => row.frameObservations.length)
      ? h("p", { role: "note" }, "已收到豆包取样观察。当前没有可关联的独立审核素材范围，因此未根据这些观察生成剪辑建议。") : null,
    safeNoChange ? h("div", { className: "plan-evidence-safe-no-change", role: "status" },
      h("strong", null, "当前没有可安全执行的进一步修改"),
      h("p", null, `在保留已确认保护内容的情况下，最短仍为 ${formatMs(safeNoChange.minimumFeasibleDurationMs)}，与目标相差 ${formatMs(safeNoChange.remainingGapMs)}。`),
    ) : null,
    evidence ? h("div", { className: "plan-evidence-list" }, ...rows.map(({ entry, decision, selectedAssetId, reviewedAssetId, frameObservations }) => {
      const alternatives = controlsAvailable && proposal && !safeNoChange
        ? safeModificationCandidates(proposal, entry.proposalEntryId)
        : [];
      const unresolvedVisual = entry.status === "UNRESOLVED" && Boolean(entry.visualBoundaryAssetIds?.length);
      const visualIds = [...new Set([...(entry.visualBoundaryAssetIds ?? []),
        ...(reviewedAssetId && entry.visualBoundaryAssetIds?.length ? [reviewedAssetId] : [])])];
      return h("details", { className: `plan-evidence-entry status-${entry.status.toLowerCase()}`, key: entry.id },
        h("summary", null,
          h("span", { className: "plan-evidence-status" }, decision && !unresolvedVisual ? REVIEW_LABEL[decision.status] : STATUS_LABEL[entry.status]),
          h("strong", null, `${formatMs(entry.interval.startMs)}–${formatMs(entry.interval.endMs)}`),
          h("span", null, assetName(proposal, selectedAssetId)),
          h("small", null, entry.explanation)),
        h("div", { className: "plan-evidence-detail" },
          h("p", null, h("b", null, "目标区间："), entry.interval.caption || entry.intervalId),
          h("p", null, h("b", null, "为什么选："), entry.explanation),

          split && h("p", null, `人工核定源范围 A：${split.ranges[0].startMs}–${split.ranges[0].endMs} ms；B：${split.ranges[1].startMs}–${split.ranges[1].endMs} ms。观察请求 ${split.requestId}。`),
          split && h("p", null, `SPLIT_CLIP：在源时间 ${split.ranges[0].endMs} ms 分割。一个片段变为相接的 A → B，原顺序和音频保持不变（NO_OP）。${split.ranges[1].endMs < split.sourceEndMs
            ? `末尾 ${split.ranges[1].endMs}–${split.sourceEndMs} ms 原样保留在第二段。` : ""}`),
          reorder && h("section", { "aria-label": "视频排序证据" },
            h("p", null, "当前顺序：" + (reorder.before.join(" → ") || "空视频轨")),
            h("p", null, "建议顺序：" + reorder.after.join(" → ")),
            reorder.song && h("p", null, "独立歌曲：" + reorder.song.name + " · " + reorder.song.durationMs + " ms。保留原音频与歌词时间。"),
            ...reorder.song?.timing.map(({ cueId }, i) => {
              const cue = proposal?.trustedPreExecutionProject.captions.find((item) => item.id === cueId);
              return cue ? h("p", { key: cueId }, cue.startMs + "–" + cue.endMs + " ms · " + cue.text + " → " + reorder.matches[i].video.name
                + " · 整段 " + reorder.matches[i].video.durationMs + " ms") : null;
            }) ?? [],
            ...reorder.matches.map(({ video, hit }, index) => h("p", { key: video.assetId + ":" + hit.frameId + ":" + index },
              hit.subject + " → " + video.name + " · " + hit.sourceTimeMs + " ms · " +
                (hit.source === "LIVE_UPSTREAM" ? "已保存真实观察" : hit.source === "USER_CONFIRMED" ? "用户确认的素材" : "本站 CLIP 相对匹配")),),
          ),
          frameObservations?.length ? h("section", { "aria-label": "豆包取样候选证据" },
            h("h4", null, "豆包两帧描述 · 候选证据"),
            h("p", null, frameVisionEvidence?.source ? frameObservationSourceLabel(frameVisionEvidence.source) : "来源未核验"),
            ...frameObservations.map((frame) => h("p", { key: frame.frameId },
              `源视频采样时间 ${frame.sourceSampleTimeMs} ms · ${frame.description} · 不确定性：${frame.uncertainty}`))) : null,
          ...visualIds.flatMap((id) => {
            const raw = evidence.visualBoundaryEvidence?.find((row) => row.assetId === id)
              ?? proposal?.rankedCandidateSets.find((set) => set.intervalId === entry.intervalId)
                ?.candidates.find((row) => row.assetId === id)?.visualBoundaryEvidence;
            if (!raw) return [];
            const asset = proposal?.trustedPreExecutionProject.assets.find((row) => row.id === id);
            const current = currentVisualBoundaryEvidence(raw, {
              assetId: id, durationMs: asset?.durationMs ?? raw.sourceRange.endMs, revision: visualRevisions?.get(id) ?? null,
            });
            const preview = visualFrames?.get(id);
            const frames = preview && current.assetRevision === preview.evidence.assetRevision && current.coverage.status !== "stale" ? preview.frames : [];
            const candidate = proposal?.rankedCandidateSets.find((set) => set.intervalId === entry.intervalId)?.candidates.find((row) => row.assetId === id);
            const hasIndependentSupport = id === entry.selectedAssetId && Boolean(entry.matching)
              || Boolean(candidate && candidateClearsMatchingThresholds(candidate) && !candidate.sourceRangePlacementLimitation);
            return [visualBoundaryDetails(current, assetName(proposal, id), frames,
              unresolvedVisual || !hasIndependentSupport || current.coverage.status === "stale")];
          }),
          entry.matching && showDetailedScores && !split ? h("div", { className: "plan-evidence-scores" },
            score("语义匹配", entry.matching.semanticScore), score("素材可用性", entry.matching.usabilityScore),
            score("时长适配", entry.matching.timingScore), score("重复惩罚", entry.matching.repetitionPenalty),
            h("span", { className: "plan-evidence-concepts" }, `支持概念：${entry.matching.matchedConcepts.join("、") || "无"}`),
            h("span", { className: "plan-evidence-concepts" }, `证据片段：${entry.matching.supportingSegmentIds.length} 个，画面时间：${entry.matching.evidenceFrameMs.map(formatMs).join("、") || "无"}`),
          ) : null,
          entry.narrative ? h("p", null, h("b", null, "为什么这样排："), entry.narrative.evidence.length
            ? entry.narrative.evidence.map((item) => item.summary).join("；")
            : "没有记录到相邻内容关系。") : null,
          entry.compiledAction ? h("p", null, h("b", null, pending ? "建议的规范编辑：" : "AI 原建议："),
            `${entry.compiledAction.actionType}：${entry.compiledAction.targetId}`) : null,
          entry.executedAction ? h("p", null, h("b", null, "实际执行："),
            `${entry.executedAction.actionType}：${entry.executedAction.targetId}，${assetName(proposal, entry.executedAction.assetId)}`) : null,
          h("p", null, h("b", null, pending ? "审核状态：" : "执行状态："),
            decision && !unresolvedVisual ? REVIEW_LABEL[decision.status] : STATUS_LABEL[entry.status],
            entry.failureCode ? `，${entry.failureCode}` : "", entry.actionResultStatus ? `，${entry.actionResultStatus}` : ""),
          pending && entry.currentProposed ? h("p", null, h("b", null, "当前 → 建议："),
            `${assetName(proposal, entry.currentProposed.currentAssetId)} → ${assetName(proposal, selectedAssetId ?? entry.currentProposed.proposedAssetId)}`) : null,
          entry.humanReview ? h("p", null, h("b", null, "人工决定："),
            `${REVIEW_LABEL[entry.humanReview.decision]}，${entry.humanReview.provenance}`,
            entry.humanReview.decision === "MODIFIED" && !split
              ? `，AI ${assetName(proposal, entry.humanReview.originalAssetId)} → 用户 ${assetName(proposal, entry.humanReview.selectedAssetId)}` : "") : null,
          !pending && entry.beforeAfter ? h("p", null, h("b", null, "执行前后："),
            `${assetName(proposal, entry.beforeAfter.assetBefore)} → ${assetName(proposal, entry.beforeAfter.assetAfter)}`,
            entry.beforeAfter.sourceStartBeforeMs !== undefined && entry.beforeAfter.sourceStartAfterMs !== undefined
              ? `，源片段 ${entry.beforeAfter.sourceStartBeforeMs}–${entry.beforeAfter.sourceEndBeforeMs}ms → ${entry.beforeAfter.sourceStartAfterMs}–${entry.beforeAfter.sourceEndAfterMs}ms` : "") : null,
          entry.matching?.rejectedAlternatives.length ? h("p", null, h("b", null, "其他候选："),
            entry.matching.rejectedAlternatives.map((item) => assetName(proposal, item.assetId)).join("、")) : null,
          controlsAvailable && decision ? h("div", { className: "plan-evidence-review-controls" },
            h("button", { type: "button", disabled: unresolvedVisual, onClick: () => onReviewDecision?.({ proposalEntryId: entry.proposalEntryId, decision: "ACCEPT" }) }, "接受"),
            h("button", { type: "button", onClick: () => onReviewDecision?.({ proposalEntryId: entry.proposalEntryId, decision: "REJECT" }) }, "拒绝"),

            split ? h("form", { onSubmit: (event: { preventDefault(): void; currentTarget: HTMLFormElement }) => {
              event.preventDefault();
              const value = new FormData(event.currentTarget).get("splitSourceMs");
              onReviewDecision?.({ proposalEntryId: entry.proposalEntryId, decision: "MODIFY", splitSourceMs: Number(value || Number.NaN) });
            } }, h("label", null, "修改分割源时间（ms）", h("input", {
              type: "number", name: "splitSourceMs", required: true, step: 1,
              defaultValue: decision.splitSourceMs ?? split.ranges[0].endMs,
            })), h("button", { type: "submit" }, "核验并保存修改")) : null,
            alternatives.length ? h("label", null, h("span", null, "修改"), h("select", {
              "aria-label": `修改 ${entry.intervalId} 的素材`,
              value: decision.status === "MODIFIED" ? decision.selectedAssetId : "",
              onChange: (event: { currentTarget: { value: string } }) => {
                if (event.currentTarget.value) onReviewDecision?.({ proposalEntryId: entry.proposalEntryId, decision: "MODIFY", selectedAssetId: event.currentTarget.value });
              },
            }, h("option", { value: "" }, "选择可信候选"), ...alternatives.map((candidate) => h("option", { key: candidate.assetId, value: candidate.assetId }, showDetailedScores ? `${candidate.assetName}，${Math.round(candidate.totalScore * 100)}/100` : candidate.assetName)))) : null,
          ) : null,
        ),
      );
    })) : null,
    controlsAvailable ? h("footer", { className: "plan-evidence-review-footer" },
      h("button", { className: "platform-primary-button", type: "button", disabled: !canExecute, onClick: onExecuteReviewed }, executionBusy ? "正在确认…" : safeNoChange ? "保持当前结果" : "执行已批准修改"),
      h("small", null, safeNoChange
        ? "确认后不会调用执行器，不会修改项目，也不会创建撤销或执行历史。"
        : pendingCount ? `仍有 ${pendingCount} 条建议待审核，暂不能执行。` : "全部条目已审核；执行前将再次校验项目状态。"),
    ) : null,
    h(EditorEvaluationPanel, { report: evaluation }),
    h(EditorRepairPanel, {
      proposal: repairProposal,
      review: repairReview,
      result: repairResult,
      executionBusy: repairExecutionBusy,
      onReviewDecision: onRepairReviewDecision,
      onExecuteReviewed: onExecuteReviewedRepair,
    }),
  );
}

function formatMs(value: number): string {
  const total = Math.max(0, Math.floor(value / 1_000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
