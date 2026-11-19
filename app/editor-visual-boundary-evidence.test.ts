import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CLIP_ANALYSIS_VERSION, CLIP_MODEL_SOURCE } from "./editor-clip-evidence.ts";
import { createPlanEvidence, parsePlanEvidence } from "./editor-plan-evidence.ts";
import { PlanEvidencePanel } from "./editor-plan-evidence-panel.ts";
import { generateEditorProposal } from "./editor-proposal-orchestrator.ts";
import { buildReviewedProposalPlan, createHumanReviewState, executeReviewedProposal, reviewProposalEntry } from "./editor-proposal-review.ts";
import { SCENE_CHANGE_DETECTION_VERSION, type SceneChangeDetectionResult } from "./editor-scene-change-detection.ts";
import { createVisualBoundaryEvidence, currentVisualBoundaryEvidence, parseVisualBoundaryEvidence } from "./editor-visual-boundary-evidence.ts";
import { createMedicalReviewInput } from "./test-support/editor-proposal-review-fixture.ts";

const asset = { assetId: "asset-consultation", durationMs: 4_000, revision: "live-revision" };
const sample = (requestedTimeMs: number) => ({ requestedTimeMs, sourceTimeMs: requestedTimeMs });
const metrics = { rgbHistogramDistance: 0.1, spatialColorDistance: 0.1, spatialColorStructureDistance: 0.1,
  spatialLuminanceDistance: 0.1, meanLuminanceDistance: 0.1, combinedDistance: 0.1 };
const detection: SceneChangeDetectionResult = {
  version: SCENE_CHANGE_DETECTION_VERSION, assetId: asset.assetId, status: "coverage-incomplete",
  timestampBasis: "requested-seek-brackets; sourceTimeMs is rounded video.currentTime, not frame PTS",
  candidates: [{ assetId: asset.assetId, beforeSample: sample(100), afterSample: sample(160),
    candidateRange: { startMs: 100, endMs: 160 }, estimateMs: 130, visualMetrics: metrics,
    boundaryType: "candidate", classification: "black-level-transition-candidate", timeUncertaintyMs: 60,
    samplingBudgetReached: true, reason: "Low light." }],
  uncoveredIntervals: [{ startMs: 200, endMs: 400, reason: "Decode gap." }], sampledTimesMs: [100, 160],
  reusedSeedFrameCount: 0, extraVisualDecodeFrameCount: 18, totalVisualSignatureFrameCount: 2,
  clipClassificationFrameCount: 0, samplingBudgetReached: true, elapsedMs: 600, signaturePayloadBytesEstimate: 4864,
  signatureMemoryBudgetBytes: 65536, failureReasons: ["Decode gap."],
};
const label = "a doctor talking with a patient in a clinic";
const clipFrames = [{ sourceTimeMs: 100, predictions: [{ label, score: 0.6 }, { label: "another candidate", score: 0.49 }] }];
const evidence = createVisualBoundaryEvidence(asset, detection, CLIP_ANALYSIS_VERSION, clipFrames);
const image = "data:image/jpeg;base64,AA==";

test("visual evidence has bounded, validated provenance, times, metrics and statuses", () => {
  assert.deepEqual(parseVisualBoundaryEvidence(JSON.parse(JSON.stringify(evidence)), asset), evidence);
  for (const edit of [
    (row: any) => { row.schemaVersion = 0; },
    (row: any) => { row.coverage.status = "verified"; },
    (row: any) => { row.boundaries[0].status = "verified"; },
    (row: any) => { row.boundaries[0].range.endMs = -1; },
    (row: any) => { row.boundaries[0].after.sourceTimeMs = 4001; },
    (row: any) => { row.boundaries[0].metrics.combinedDistance = NaN; },
    (row: any) => { row.boundaries[0].metrics.combinedDistance = -0.01; },
    (row: any) => { row.coverage.gaps[0].reason = "x".repeat(321); },
    (row: any) => { row.coverage.sampledTimesMs = Array(24).fill(100); },
    (row: any) => { row.boundaries = Array(9).fill(row.boundaries[0]); },
    (row: any) => { row.clip.frames[0].predictions[0].score = Infinity; },
    (row: any) => { row.assetId = "removed"; },
  ]) {
    const row = structuredClone(evidence);
    edit(row);
    assert.throws(() => parseVisualBoundaryEvidence(row, asset), /Invalid visual boundary evidence/);
  }
  assert.equal(currentVisualBoundaryEvidence(evidence, { ...asset, revision: "changed" }).coverage.status, "stale");
  assert.equal(currentVisualBoundaryEvidence(evidence, { ...asset, revision: null }).boundaries.length, 0);
  assert.equal(currentVisualBoundaryEvidence(undefined, asset).coverage.status, "unavailable");
});

function generate(semantic: boolean) {
  const baseline = createMedicalReviewInput();
  const project = { ...baseline.project, assets: baseline.project.assets.filter((a) => a.id === asset.assetId || a.id === "seed-0") };
  const first = baseline.videoAnalyses.find((analysis) => analysis.assetId === asset.assetId)!;
  const independent = { ...first, analysisVersion: CLIP_ANALYSIS_VERSION, segments: first.segments.map((segment) => ({
    ...segment, concepts: ["医生问诊"], visualEvidence: {
      model: CLIP_MODEL_SOURCE,
      frames: [{ sourceTimeMs: 100, image, predictions: [{ label, score: 0.95, cosineSimilarity: 0.5, logit: 1 }] }],
    },
  })) };
  const revisions = new Map([[asset.assetId, asset.revision]]);
  const proposal = generateEditorProposal({
    project, captionScopeIds: ["interval-consultation"], captionConcepts: [{ captionId: "interval-consultation", concepts: ["医生问诊"] }],
    videoAnalyses: semantic ? [independent] : [], visualReview: {
      revisions, evidenceByAsset: new Map([[asset.assetId, evidence]]),
    },
  });
  if (!proposal.ok) assert.fail(proposal.message);
  return { proposal: proposal.bundle, revisions };
}

test("boundary-only proposal is visible and unresolved, with neither approval nor forged approval yielding an action", () => {
  const { proposal, revisions } = generate(false);
  const project = proposal.trustedPreExecutionProject;
  const entry = proposal.planEvidence.entries[0];
  const decision = { proposalEntryId: entry.id, decision: "ACCEPT" as const };
  const review = createHumanReviewState(proposal);
  assert.equal(entry.status, "UNRESOLVED");
  assert.equal(proposal.compiledPlan.canonicalPlan.actions.length, 0);
  assert.ok(proposal.rankedCandidateSets[0].candidates.some((candidate) => candidate.visualBoundaryEvidence?.boundaries.length && !candidate.supportingSourceRanges.length));
  assert.throws(() => reviewProposalEntry(proposal, review, decision), /不足/);
  assert.throws(() => buildReviewedProposalPlan(proposal, {
    ...review, lifecycle: "READY_TO_EXECUTE", entries: [{ ...review.entries[0], status: "ACCEPTED", provenance: "USER_ACCEPTED" }],
  }, project, revisions), /未解决/);
  const html = renderToStaticMarkup(createElement(PlanEvidencePanel, {
    proposal, review, evidence: proposal.planEvidence, visualRevisions: revisions, onReviewDecision: () => {},
    visualFrames: new Map([[asset.assetId, { evidence, frames: [{ source: "clip" as const, sourceTimeMs: 100, image }] }]]),
  }));
  for (const text of ["待确认候选", "未解决区间", "采样预算已耗尽", "语义有歧义", "不足以支持", "源视频取样 100 ms"]) assert.ok(html.includes(text), text);
  const rejected = reviewProposalEntry(proposal, review, { ...decision, decision: "REJECT" });
  const result = executeReviewedProposal({ proposal, review: rejected, currentProject: project, executionUpdatedAt: project.updatedAt }, {
    executePlan: () => assert.fail("Unresolved/rejected entry reached the executor."),
  });
  assert.equal(result.planEvidence.entries[0].status, "UNRESOLVED");
  assert.equal(result.history.shouldRecord, false);
});

test("independent semantic match preserves canonical action and history while review never verifies a boundary", () => {
  const { proposal, revisions } = generate(true);
  const project = proposal.trustedPreExecutionProject;
  const action = proposal.compiledPlan.canonicalPlan.actions[0];
  assert.deepEqual([action.type, action.startSeconds, action.endSeconds], ["MATCH_ASSET_TO_SEGMENT", 0, 2]);
  const review = reviewProposalEntry(proposal, createHumanReviewState(proposal), { proposalEntryId: proposal.proposalEntries[0].proposalEntryId, decision: "ACCEPT" });
  const input = { proposal, review, currentProject: project, executionUpdatedAt: "2026-10-25T03:00:00.000Z" };
  assert.throws(() => executeReviewedProposal({ ...input, visualRevisions: new Map([[asset.assetId, "changed"]]) }), /版本已变化/);
  assert.throws(() => buildReviewedProposalPlan({
    ...proposal, compiledPlan: { ...proposal.compiledPlan,
      canonicalPlan: { ...proposal.compiledPlan.canonicalPlan, actions: [{ ...action, startSeconds: 0.13 }] },
    },
  }, review, project, revisions), /原有时间线范围/);
  const result = executeReviewedProposal({ ...input, visualRevisions: revisions });
  assert.equal(result.execution?.appliedActionCount, 1);
  assert.deepEqual(result.history.undoProject, project);
  assert.equal(result.history.redoProject?.tracks[0].clips[0].assetId, asset.assetId);
  assert.equal(result.history.redoProject?.tracks[0].clips[0].sourceInMs, 0);
  assert.deepEqual(result.planEvidence.visualBoundaryEvidence, proposal.planEvidence.visualBoundaryEvidence);
  assert.deepEqual(parsePlanEvidence(JSON.parse(JSON.stringify(result.planEvidence))), result.planEvidence);
});

test("legacy plan schema parses without visual fields and rejects dangling visual references", () => {
  const input = createMedicalReviewInput();
  const result = generateEditorProposal(input);
  if (!result.ok) assert.fail(result.message);
  const proposal = result.bundle;
  const legacy = createPlanEvidence({ intervals: proposal.matchingIntervals, rankedCandidateSets: proposal.rankedCandidateSets,
    narrativePlan: proposal.narrativePlan, compiledPlan: proposal.compiledPlan, preExecutionProject: input.project });
  assert.equal(legacy.schemaVersion, 2);
  assert.equal(parsePlanEvidence(legacy), legacy);
  assert.equal(legacy.visualBoundaryEvidence, undefined);
  assert.throws(() => parsePlanEvidence({ ...legacy, entries: [{ ...legacy.entries[0], visualBoundaryAssetIds: ["gone"] }] }), /Invalid visual evidence reference/);
});
