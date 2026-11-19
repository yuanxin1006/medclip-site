import assert from "node:assert/strict";
import { test } from "node:test";
import { createMedicalReviewInput } from "./test-support/editor-proposal-review-fixture.ts";
import { planConfirmedVisualSplit, visualSplitEvidenceIsCurrent } from "./editor-confirmed-visual-split.ts";
import { cloneProject } from "./editor-core.ts";
import { createHumanReviewState, executeReviewedProposal, reviewProposalEntry } from "./editor-proposal-review.ts";
import type { FrameVisionEvidence } from "./editor/FrameVisionPanel.tsx";

function fixture() {
  const { project } = createMedicalReviewInput();
  const clip = project.tracks[0].clips[0];
  const evidence: FrameVisionEvidence = {
    assetId: clip.assetId, sourceUrl: "blob:fixture", ownerUserId: "test-user",
    source: "LIVE_UPSTREAM", requestId: "test-request", sourceAssetDigest: "a".repeat(64),
    observations: [500, 1500].map((sourceSampleTimeMs, i) => ({
      frameId: "frame-" + i, sourceSampleTimeMs, description: "测试观察", uncertainty: "细节无法确认",
    })),
  };
  return { project, evidence, requirement: "保留范围 A，再接范围 B。",
    ranges: [{ startMs: 0, endMs: 1000 }, { startMs: 1000, endMs: 1997 }] as const };
}

test("confirmed visual split keeps owner and content binding, rejects unsupported ranges", () => {
  const input = fixture();
  const binding = planConfirmedVisualSplit(input)!.confirmedVisualSplit!;
  assert.equal(visualSplitEvidenceIsCurrent(binding, { ...input.evidence, assetId: "other" }), false);
  assert.equal(visualSplitEvidenceIsCurrent(binding, { ...input.evidence, ownerUserId: "other" }), false);
  assert.equal(visualSplitEvidenceIsCurrent(binding, { ...input.evidence, sourceAssetDigest: "b".repeat(64) }), false);
  assert.throws(() => planConfirmedVisualSplit({ ...input, evidence: { ...input.evidence, source: "MOCK_FIXTURE" } }), /真实取样/);
  assert.throws(() => planConfirmedVisualSplit({ ...input, ranges: [{ startMs: 0, endMs: 600 }, { startMs: 601, endMs: 1997 }] }), /连续/);
  assert.throws(() => planConfirmedVisualSplit({ ...input, ranges: [{ startMs: 0, endMs: 400 }, { startMs: 400, endMs: 1997 }] }), /真实取样/);
  const locked = cloneProject(input.project);
  locked.tracks[0].locked = true;
  assert.throws(() => planConfirmedVisualSplit({ ...input, project: locked }), /加入时间线/);
});

test("review requires the confirmed boundary and the exact project version", () => {
  const input = fixture();
  const proposal = planConfirmedVisualSplit(input)!;
  const pending = createHumanReviewState(proposal);
  const proposalEntryId = proposal.proposalEntries[0].proposalEntryId;
  assert.throws(() => reviewProposalEntry(proposal, pending, { proposalEntryId, decision: "MODIFY", splitSourceMs: 999 }), /共同边界/);
  const accepted = reviewProposalEntry(proposal, pending, { proposalEntryId, decision: "ACCEPT" });
  const stale = cloneProject(input.project);
  stale.tracks[0].clips[0].sourceOutMs--;
  assert.throws(() => executeReviewedProposal({ proposal, review: accepted, currentProject: stale,
    executionUpdatedAt: "2026-11-15T05:00:00.000Z" }), /变化|失效/);
  const executed = executeReviewedProposal({ proposal, review: accepted, currentProject: input.project,
    executionUpdatedAt: "2026-11-15T05:00:00.000Z" });
  assert.equal(executed.status, "EXECUTED");
  assert.equal(executed.history.shouldRecord, true);
  assert.deepEqual(executed.history.undoProject, input.project);
  const result = executed.history.redoProject!;
  assert.deepEqual(result.tracks[0].clips.slice(0, 2).map((clip) => [clip.sourceInMs, clip.sourceOutMs]), [[0, 1000], [1000, 2000]]);
  assert.deepEqual(result.tracks[0].clips.slice(2), input.project.tracks[0].clips.slice(1));
  assert.deepEqual(result.audioSelection, input.project.audioSelection);
  assert.equal(planConfirmedVisualSplit({ ...input, project: result }), null);
});
