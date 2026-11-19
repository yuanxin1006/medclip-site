import { timedSplitFits, type TimedMatchSegment } from "./editor-text-video-match.ts";
import { cloneProject, type EditorProject } from "./editor-core.ts";
import { parseAIEditingPlan, validateExecutableActions, type EditorAIPlanAction } from "./editor-ai-requirements.ts";
import { createEditorProjectFingerprint, createPlanEvidence } from "./editor-plan-evidence.ts";
import type { EditorProposalBundle } from "./editor-proposal-orchestrator.ts";
import type { ConstraintSetV1 } from "./editor-constraints.ts";
import type { FrameVisionEvidence } from "./editor/FrameVisionPanel.tsx";

type SourceRange = Readonly<{ startMs: number; endMs: number }>;
export type ConfirmedVisualSplit = Readonly<{
  assetId: string;
  ownerUserId: string;
  requestId: string;
  sourceAssetDigest: string;
  frameIds: readonly string[];
  ranges: readonly [SourceRange, SourceRange];
  sourceEndMs: number;
}>;

export function confirmedSplitAction(project: EditorProject, binding: ConfirmedVisualSplit, targetId: string, atMs: number): EditorAIPlanAction {
  const clip = project.tracks.find((track) => track.type === "video" && !track.locked)
    ?.clips.find((item) => item.id === targetId && item.assetId === binding.assetId);
  const [a, b] = binding.ranges;
  const asset = project.assets.find((item) => item.id === binding.assetId);
  if (!clip || !asset || asset.kind !== "视频" || clip.sourceOutMs > asset.durationMs
    || clip.speedCurve.some((point) => point.rate !== 1)
    || clip.timelineEndMs - clip.timelineStartMs !== clip.sourceOutMs - clip.sourceInMs
    || project.captions.some((caption) => caption.videoClipId === clip.id)) {
    throw new Error("请使用原速、未锁定且无绑定字幕的当前视频片段。现有保护和音频设置需要保留。");
  }
  if (![a.startMs, a.endMs, b.startMs, b.endMs, atMs].every(Number.isSafeInteger)
    || a.startMs !== clip.sourceInMs || a.endMs !== b.startMs || a.endMs !== atMs
    || a.startMs >= atMs || atMs >= b.endMs || b.endMs > clip.sourceOutMs || clip.sourceOutMs !== binding.sourceEndMs) {
    throw new Error("分割点必须等于两个已确认源范围的共同边界，且范围必须仍属于当前原片段。请重新核定范围后生成建议。");
  }
  return { type: "SPLIT_CLIP", targetId, assetId: "", splitAtSeconds: (atMs - clip.sourceInMs) / 1000, reason: "在用户确认的源范围交界处分割；保留全部画面。" };
}

export function visualSplitEvidenceIsCurrent(binding: ConfirmedVisualSplit, evidence: FrameVisionEvidence | null) {
  return evidence?.source === "LIVE_UPSTREAM" && evidence.assetId === binding.assetId && evidence.ownerUserId === binding.ownerUserId
    && evidence.requestId === binding.requestId && evidence.sourceAssetDigest === binding.sourceAssetDigest
    && evidence.observations.length === 2 && binding.ranges.every((range, i) =>
      binding.frameIds[i] === evidence.observations[i].frameId && range.startMs <= evidence.observations[i].sourceSampleTimeMs
      && evidence.observations[i].sourceSampleTimeMs < range.endMs);
}

export function planConfirmedVisualSplit(input: {
  project: EditorProject;
  evidence: FrameVisionEvidence;
  requirement: string;
  ranges: ConfirmedVisualSplit["ranges"];
  constraintSet?: ConstraintSetV1;
  timedSegments?: readonly TimedMatchSegment[];
}): EditorProposalBundle | null {
  const { project, evidence, ranges, constraintSet } = input;
  const requirement = input.requirement.trim();
  const clipTrack = project.tracks.find((track) => track.type === "video" && !track.locked);
  const clips = clipTrack?.clips.filter((clip) => clip.assetId === evidence.assetId) ?? [];
  if (!requirement || requirement.length > 240 || !evidence.ownerUserId || !evidence.requestId || !evidence.sourceAssetDigest) {
    throw new Error("请输入剪辑需求并恢复属于当前登录用户的已保存真实观察。");
  }
  const [a, b] = ranges;
  if (![a.startMs, a.endMs, b.startMs, b.endMs].every(Number.isSafeInteger)
    || a.startMs < 0 || a.startMs >= a.endMs || a.endMs !== b.startMs || b.startMs >= b.endMs) {
    throw new Error("请确认两个连续且递增的源范围。");
  }
  const existingLeft = clips.find((clip) => clip.sourceInMs === a.startMs && clip.sourceOutMs === a.endMs);
  const existingRight = existingLeft && clips.find((clip) => clip.sourceInMs === b.startMs && clip.sourceOutMs >= b.endMs
    && existingLeft.timelineEndMs === clip.timelineStartMs);
  const targets = clips.filter((clip) => clip.sourceInMs === a.startMs && clip.sourceOutMs >= b.endMs);
  if (targets.length > 1 || (targets.length && existingRight)) throw new Error("时间线有多个符合源范围的片段，请保留一个明确的分割目标。");
  const [target] = targets;
  const binding: ConfirmedVisualSplit = { assetId: evidence.assetId, ownerUserId: evidence.ownerUserId, requestId: evidence.requestId,
    sourceAssetDigest: evidence.sourceAssetDigest, frameIds: evidence.observations.map((frame) => frame.frameId),
    ranges, sourceEndMs: target?.sourceOutMs ?? existingRight?.sourceOutMs ?? 0 };
  if (!visualSplitEvidenceIsCurrent(binding, evidence)) throw new Error("两个源范围必须分别包含对应的真实取样，且来自当前素材。");
  if (!target && existingRight) return null;
  if (!target) throw new Error("请先将包含两个源范围的原视频片段加入时间线。");
  if (constraintSet) {
    throw new Error("此分割流程不能迁移当前保护范围的片段绑定，已暂停分割。请保留原保护设置。");
  }
  if (input.timedSegments && (!input.timedSegments.every((segment) => project.captions.some((caption) =>
    caption.id === segment.id && caption.startMs === segment.startMs && caption.endMs === segment.endMs && caption.text === segment.text))
    || !timedSplitFits(target, ranges, input.timedSegments))) {
    throw new Error("推荐源范围无法完整覆盖原字幕／歌词时间。请核对候选范围；原时间轴保持不变。");
  }
  const action = confirmedSplitAction(project, binding, target.id, a.endMs);
  const canonicalPlan = parseAIEditingPlan({ summary: requirement, actions: [action], unsupported: [], warnings: [] });
  validateExecutableActions(canonicalPlan, { project, ownedAssetIds: new Set(project.assets.map((asset) => asset.id)),
    audioSourceDurationMs: project.audioSelection.sourceDurationMs });
  const interval = { id: "confirmed-visual-split", timelineStartMs: target.timelineStartMs, timelineEndMs: target.timelineEndMs,
    text: requirement, concepts: [] };
  const support = ranges.map((range, i) => ({ segmentId: binding.frameIds[i], sourceStartMs: range.startMs,
    sourceEndMs: range.endMs, confidence: 0, usability: 0, matchedConcepts: [] }));
  const frameTimes = evidence.observations.map((frame) => frame.sourceSampleTimeMs);
  const match = { assetId: evidence.assetId, semanticScore: 0, usabilityScore: 0, timingScore: 0, repetitionPenalty: 0, totalScore: 0,
    matchedConcepts: [], supportingSegmentIds: binding.frameIds, supportingSourceRanges: support, evidenceFrameMs: frameTimes,
    sourceRangePlacementLimitation: false, semanticEvidence: { intervalConcepts: [], conceptSupport: [], aggregateConceptSupport: 0, strongestSegmentSupport: 0 },
    timingEvidence: { intervalDurationMs: target.timelineEndMs - target.timelineStartMs, sourceDurationMs: target.sourceOutMs - target.sourceInMs },
    repetitionEvidence: { usageCount: 0, immediateRepeat: false } };
  const ranked = [{ intervalId: interval.id, selectedAssetId: evidence.assetId, confidence: 0, candidates: [match] }];
  const narrativePlan: EditorProposalBundle["narrativePlan"] = { intervalPlans: [{ status: "resolved", intervalId: interval.id,
    assetId: evidence.assetId, localScore: 0, narrativeScore: 0, semanticScore: 0, supportingSegmentIds: binding.frameIds,
    supportingSourceRanges: support, evidenceFrameMs: frameTimes, matchEvidence: match, transitionEvidence: [] }],
    totalLocalScore: 0, totalNarrativeScore: 0, totalSequenceScore: 0, totalSemanticScore: 0, totalSequenceRepetitionPenalty: 0, unresolvedIntervalIds: [] };
  const compiledPlan: EditorProposalBundle["compiledPlan"] = {
    schemaVersion: 1, mode: "CONFIRMED_VISUAL_SPLIT", status: "VALIDATED", sourceNarrativeReference: binding.requestId,
    canonicalPlan, intervalActionMap: [{ intervalId: interval.id, narrativePlanIndex: 0, status: "COMPILED", targetClipId: target.id,
      actionIndex: 0, actionType: "SPLIT_CLIP", supportingSegmentIds: binding.frameIds, narrativeReasonCodes: [] }],
    unresolvedIntervalIds: [], unsupportedIntervalIds: [], warnings: [], errors: [], canonicalValidation: { parser: "parseAIEditingPlan", valid: true },
  };
  const planEvidence = createPlanEvidence({ intervals: [interval], rankedCandidateSets: ranked, narrativePlan, compiledPlan,
    preExecutionProject: project });
  const entry = planEvidence.entries[0];
  return { schemaVersion: 1, proposalId: crypto.randomUUID(), status: "PENDING_REVIEW", confirmedVisualSplit: binding,
    sourceProjectFingerprint: createEditorProjectFingerprint(project), matchingIntervals: [interval], rankedCandidateSets: ranked,
    narrativePlan, compiledPlan, trustedPreExecutionProject: cloneProject(project), planEvidence,
    proposalEntries: [{ proposalEntryId: entry.proposalEntryId, intervalId: interval.id, actionIndex: 0, targetId: target.id,
      selectedAssetId: evidence.assetId, candidateAlternativeAssetIds: [] }],
    evidenceMetadata: { videoAnalysisVersions: [], providerCalls: 0, networkCalls: 0 } };
}
