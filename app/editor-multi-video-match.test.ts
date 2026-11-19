import { applyAIEditingPlan } from "./editor-ai-requirements.ts";
import { executeCompiledNarrativeActionPlan } from "./editor-compiled-plan-execution.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMedicalReviewInput } from "./test-support/editor-proposal-review-fixture.ts";
import { orderedVisualSubjects, rankAcrossVideos, type IndexedVideo } from "./editor-multi-video-match.ts";
import { planSemanticReorder, planSemanticTimeline } from "./editor-semantic-reorder.ts";
import { createHumanReviewState, executeReviewedProposal, reviewProposalEntry } from "./editor-proposal-review.ts";
import { createVisualBoundaryEvidence } from "./editor-visual-boundary-evidence.ts";
import { createFullAudioSelection } from "./editor-core.ts";
import { LOCAL_VIDEO_SEARCH } from "./editor-local-video-search.ts";

test("parses direct order, relative placement, subtitle order and uncertainty", () => {
  assert.deepEqual(orderedVisualSubjects("先展示杯子，再展示笔记。", []), ["杯子", "笔记"]);
  assert.deepEqual(orderedVisualSubjects("先杯子，后教材", []), ["杯子", "教材"]);
  assert.deepEqual(orderedVisualSubjects("把教材画面放在讲授画面后面。", []), ["讲授画面", "教材画面"]);
  assert.deepEqual(orderedVisualSubjects("先放室内场景，再放室外场景。", []), ["室内场景", "室外场景"]);
  assert.deepEqual(orderedVisualSubjects("按照字幕内容的先后顺序排列视频。", [
    { id: "2", text: "后一句", startMs: 1200, endMs: 2000 }, { id: "1", text: "前一句", startMs: 0, endMs: 1200 },
  ]), ["前一句", "后一句"]);
  assert.throws(() => orderedVisualSubjects("杯子或者笔记，顺序不限", []), /明确/);
});
function video(assetId: string, digest: string, label: string, similarity: number): IndexedVideo {
  const video = { assetId, digest, name: assetId, sourceUrl: "blob:" + assetId, durationMs: 2000 };
  const frame = { assetId, frameId: assetId + "-frame", requestedTimeMs: 500, sourceTimeMs: 500, jpegSha256: digest, image: "" };
  const boundaryEvidence = createVisualBoundaryEvidence({ assetId, revision: digest, durationMs: 2000 }, undefined, "fixture");
  return { video, result: { request: { version: LOCAL_VIDEO_SEARCH.version, assetId, sourceAssetDigest: digest, durationMs: 2000,
    requirement: "杯子", frames: [frame] }, requestBytes: 1, boundaryEvidence, hits: [], boundary: null, reviewWindow: null,
    singleReviewRange: null, frames: [{ ...frame, predictions: [{ label, score: 0.5, cosineSimilarity: similarity }] }],
    clipError: false, elapsedMs: 1 } };
}
const cup = "an insulated tumbler or mug", book = "an open textbook with printed pages";

test("asset ranking treats close visual scores as ambiguous and rejects unsupported text", () => {
  const inputs = [video("book", "a".repeat(64), book, 0.31), video("cup", "b".repeat(64), cup, 0.26)];
  const rows = rankAcrossVideos(["杯子", "教材书页", "夜空的火箭"], inputs);
  assert.deepEqual(rows.map((row) => [row.status, row.choices[0]?.video.assetId]), [
    ["matched", "cup"], ["matched", "book"], ["unmatched", undefined],
  ]);
  assert.equal(rankAcrossVideos(["杯子"], [...inputs, video("other-cup", "c".repeat(64), cup, 0.255)])[0].status, "ambiguous");
});

function scenario() {
  const { project } = createMedicalReviewInput();
  project.tracks[0].clips = project.tracks[0].clips.slice(0, 2);
  project.captions = [];
  project.durationMs = 4000;
  const [first, second] = project.tracks[0].clips;
  project.assets = project.assets.filter((asset) => [first.assetId, second.assetId].includes(asset.id))
    .map((asset) => ({ ...asset, durationMs: 2000 }));
  const inputs = [video(first.assetId, "a".repeat(64), book, 0.31), video(second.assetId, "b".repeat(64), cup, 0.26)];
  return { project, matches: rankAcrossVideos(["杯子", "教材书页"], inputs).map((row) => row.choices[0]),
    requirement: "先展示杯子，再展示教材书页", protectedProject: false, externalAudio: false };
}

test("existing review performs canonical reorder, preserves content and creates undo snapshots", () => {
  const input = scenario();
  const planned = planSemanticReorder(input);
  assert.equal(planned.status, "READY");
  if (planned.status !== "READY") return;
  const { proposal } = planned;
  const proposalEntryId = proposal.proposalEntries[0].proposalEntryId;
  const review = createHumanReviewState(proposal);
  const accepted = reviewProposalEntry(proposal, review, { proposalEntryId, decision: "ACCEPT" });
  const original = structuredClone(input.project);
  const result = executeReviewedProposal({ proposal, review: accepted, currentProject: input.project, executionUpdatedAt: "2026-11-15T00:00:00.000Z" });
  assert.equal(result.status, "EXECUTED", result.execution?.failureCode);
  assert.deepEqual(input.project, original);
  assert.deepEqual(result.history.undoProject, original);
  const reordered = result.history.redoProject!;
  assert.deepEqual(reordered.tracks[0].clips.map((clip) => clip.id), original.tracks[0].clips.map((clip) => clip.id).reverse());
  assert.equal(reordered.durationMs, original.durationMs);
  assert.deepEqual(reordered.audioSelection, original.audioSelection);
  assert.equal(planSemanticReorder({ ...input, project: reordered }).status, "NO_OP");
});

test("protection, bound subtitles, audio and unsupported timeline structures block reorder", () => {
  const input = scenario();
  assert.throws(() => planSemanticReorder({ ...input, protectedProject: true }), /保护/);
  assert.throws(() => planSemanticReorder({ ...input, externalAudio: true }), /音频/);
  const caption = { id: "cue", text: "保留时间", startMs: 0, endMs: 1000, videoClipId: input.project.tracks[0].clips[0].id };
  assert.throws(() => planSemanticReorder({ ...input, project: { ...input.project, captions: [caption] } }), /字幕/);
  const gap = structuredClone(input.project);
  gap.tracks[0].clips[1].timelineStartMs += 100;
  gap.tracks[0].clips[1].timelineEndMs += 100;
  assert.throws(() => planSemanticReorder({ ...input, project: gap }), /空隙/);
});

test("ten clips form an atomic nine-action plan and a corrupt apply cannot publish a partial order", () => {
  const base = scenario();
  const clip = base.project.tracks[0].clips[0];
  const asset = base.project.assets[0];
  base.project.durationMs = 20_000;
  base.project.tracks[0].clips = Array.from({ length: 10 }, (_, i) => ({ ...clip, id: "clip-" + i, name: "file-" + i, assetId: "asset-" + i,
    timelineStartMs: i * 2000, timelineEndMs: (i + 1) * 2000 }));
  base.project.assets = base.project.tracks[0].clips.map((row) => ({ ...asset, id: row.assetId, name: row.name }));
  const wanted = [...base.project.tracks[0].clips].reverse();
  const matches = wanted.map((row, i) => ({
    video: { assetId: row.assetId, name: row.name, sourceUrl: "blob:" + row.id, digest: String(i).repeat(64), durationMs: 2000 },
    hit: { subject: "目标 " + i, sourceTimeMs: 500, frameId: "frame-" + i, source: "USER_CONFIRMED" as const, score: 0 },
  }));
  const input = { ...base, matches };
  const planned = planSemanticReorder(input);
  if (planned.status !== "READY") return assert.fail("expected reorder");
  const { proposal } = planned;
  assert.equal(proposal.compiledPlan.canonicalPlan.actions.length, 9);
  let review = createHumanReviewState(proposal);
  for (const entry of proposal.proposalEntries) review = reviewProposalEntry(proposal, review, { proposalEntryId: entry.proposalEntryId, decision: "ACCEPT" });
  const updated = { proposal, review, currentProject: input.project, executionUpdatedAt: "2026-11-15T00:00:00.000Z" };
  const result = executeReviewedProposal(updated);
  assert.deepEqual(result.history.redoProject?.tracks[0].clips.map((row) => row.assetId), wanted.map((row) => row.assetId));
  assert.deepEqual(result.history.undoProject, input.project);
  assert.equal(planSemanticReorder({ ...input, project: result.history.redoProject! }).status, "NO_OP");
  const duplicate = input.matches.map((item, i) => i === 1
    ? { ...item, video: { ...item.video, digest: input.matches[0].video.digest } } : item);
  assert.throws(() => planSemanticReorder({ ...input, matches: duplicate }), /内容不同/);
  const veto = reviewProposalEntry(proposal, review, { proposalEntryId: proposal.proposalEntries[3].proposalEntryId, decision: "REJECT" });
  assert.equal(executeReviewedProposal({ ...updated, review: veto }).history.shouldRecord, false);
  const faulty = executeReviewedProposal(updated, { executePlan: (request) => executeCompiledNarrativeActionPlan(request, {
    applyPlan: (value, context) => {
      const applied = applyAIEditingPlan(value, context);
      // Simulate a fault leaving a partially changed source range after processing the batch.
      applied.project.tracks[0].clips[1].sourceOutMs--;
      return applied;
    },
  }) });
  assert.equal(faulty.status, "EXECUTION_FAILED");
  assert.equal(faulty.history.shouldRecord, false);
  assert.deepEqual(faulty.execution?.postProject, input.project);
});

test("song reorder checks the final caption intervals and keeps the audio selection", () => {
  const input = scenario();
  input.project.audioSelection = { mode: "full", sourceDurationMs: 4000, sourceInMs: 0, sourceOutMs: 4000, selectedDurationMs: 4000 };
  input.project.captions = [
    { id: "first", text: "杯", startMs: 100, endMs: 1900, provenance: "IMPORTED_SRT" },
    { id: "second", text: "书", startMs: 2100, endMs: 3900, provenance: "IMPORTED_SRT" },
  ];
  const song = { audioId: "fixture", sourceUrl: "blob:fixture", name: "song.wav", durationMs: 4000, timing: input.matches.map(({ video }, i) => ({
    assetId: video.assetId, cueId: input.project.captions[i].id,
  })) };
  const planned = planSemanticReorder({ ...input, externalAudio: true, song });
  if (planned.status !== "READY") return assert.fail("expected song plan");
  const { proposal } = planned;
  const accepted = reviewProposalEntry(proposal, createHumanReviewState(proposal), { proposalEntryId: proposal.proposalEntries[0].proposalEntryId, decision: "ACCEPT" });
  const result = executeReviewedProposal({ proposal, review: accepted, currentProject: input.project, executionUpdatedAt: "2026-11-15T00:00:00.000Z" });
  assert.equal(result.status, "EXECUTED", result.execution?.failureCode);
  assert.deepEqual(result.history.redoProject?.captions, input.project.captions);
  assert.deepEqual(result.history.redoProject?.audioSelection, input.project.audioSelection);
  const edited = structuredClone(input.project);
  const longerAsset = edited.assets.find((asset) => asset.id === input.matches[0].video.assetId)!;
  longerAsset.durationMs = 2600;
  const withTrim = input.matches.map((match, i) => i === 0
    ? { ...match, video: { ...match.video, durationMs: longerAsset.durationMs } } : match);
  const editedPlan = planSemanticReorder({ ...input, matches: withTrim, project: edited, externalAudio: true, song });
  if (editedPlan.status !== "READY") return assert.fail("expected existing trimmed clip to remain eligible");
  const editReview = createHumanReviewState(editedPlan.proposal);
  const editAccepted = reviewProposalEntry(editedPlan.proposal, editReview, {
    proposalEntryId: editedPlan.proposal.proposalEntries[0].proposalEntryId, decision: "ACCEPT",
  });
  const editResult = executeReviewedProposal({ proposal: editedPlan.proposal, review: editAccepted, currentProject: edited,
    executionUpdatedAt: "2026-11-15T00:00:00.000Z" });
  assert.equal(editResult.status, "EXECUTED");
  assert.equal(editResult.history.redoProject?.tracks[0].clips[0].sourceOutMs, 2000);
  for (const durationMs of [3700, 4500]) assert.throws(() => planSemanticReorder({ ...input, externalAudio: true, song: { ...song, durationMs } }), /时长不一致/);
  const misaligned = structuredClone(input.project);
  misaligned.captions[0].endMs = 2200;
  misaligned.captions[1].startMs = 2250;
  assert.throws(() => planSemanticReorder({ ...input, project: misaligned, externalAudio: true, song }), /时长冲突/);
  const unreviewed = structuredClone(input.project);
  unreviewed.captions[0].provenance = "ASR";
  assert.throws(() => planSemanticReorder({ ...input, project: unreviewed, externalAudio: true, song }), /独立 SRT/);
});

function emptyTimeline() {
  const input = scenario();
  input.project.tracks.forEach((track) => { track.clips = []; });
  input.project.tracks.push({ id: "audio-main", type: "audio", name: "主音频", clips: [] });
  input.project.assets = [];
  input.project.durationMs = 1000;
  input.project.audioSelection = createFullAudioSelection(0);
  input.project.primarySongAssetId = null;
  return input;
}

test("add full library clips and the independent song as one reviewed transaction", () => {
  const input = emptyTimeline();
  input.project.captions = input.matches.map(({ hit }, i) => ({
    id: "srt-" + i, text: hit.subject, startMs: i * 2000 + 100, endMs: (i + 1) * 2000 - 100, provenance: "IMPORTED_SRT",
  }));
  const song = { audioId: "local-song", sourceUrl: "blob:local", name: "song.wav", durationMs: 4000, digest: "a".repeat(64), timing: input.matches.map(({ video }, i) => ({
    assetId: video.assetId, cueId: "srt-" + i,
  })) };
  const plan = planSemanticTimeline({ ...input, song, attachSong: true });
  if (plan.status !== "READY") return assert.fail("expected assembly with song");
  const { proposal } = plan;
  let review = createHumanReviewState(proposal);
  const original = structuredClone(input.project);
  for (const entry of proposal.proposalEntries) review = reviewProposalEntry(proposal, review, { proposalEntryId: entry.proposalEntryId, decision: "ACCEPT" });
  assert.deepEqual(input.project, original);
  const request = { proposal, review, currentProject: input.project, currentAssemblyAssetIds: [...input.matches.map(({ video }) => video.assetId), song.audioId],
    executionUpdatedAt: "2026-11-15T00:00:00.000Z" };
  const result = executeReviewedProposal(request);
  assert.equal(result.status, "EXECUTED", result.execution?.failureCode);
  assert.equal(result.execution?.appliedActionCount, 3);
  assert.deepEqual(result.history.undoProject, original);
  const next = result.history.redoProject!;
  assert.equal(next.primarySongAssetId, song.audioId);
  assert.equal(next.primarySongDigest, song.digest);
  assert.deepEqual(next.audioSelection, createFullAudioSelection(4000));
  assert.deepEqual(next.captions, original.captions);
  assert.deepEqual(next.tracks[0].clips.map(({ assetId, sourceInMs, sourceOutMs, timelineStartMs }) => [assetId, sourceInMs, sourceOutMs, timelineStartMs]),
    input.matches.map(({ video }, i) => [video.assetId, 0, 2000, i * 2000]));
  assert.equal(planSemanticTimeline({ ...input, project: next, song, attachSong: false }).status, "NO_OP");
  const veto = reviewProposalEntry(proposal, review, { proposalEntryId: proposal.proposalEntries[1].proposalEntryId, decision: "REJECT" });
  assert.equal(executeReviewedProposal({ ...request, review: veto }).history.shouldRecord, false);
  const removed = executeReviewedProposal({ ...request, currentAssemblyAssetIds: request.currentAssemblyAssetIds.slice(1) });
  assert.equal(removed.status, "EXECUTION_FAILED");
  assert.deepEqual(removed.execution?.postProject, original);
  assert.throws(() => executeReviewedProposal({ ...request, currentProject: { ...input.project, title: "changed-project" } }), /变化/);
  const damaged = executeReviewedProposal(request, { executePlan: (call) => executeCompiledNarrativeActionPlan(call, {
    applyPlan: (value, context) => {
      const applied = applyAIEditingPlan(value, context);
      applied.project.tracks[0].clips.pop();
      return applied;
    },
  }) });
  assert.equal(damaged.execution?.failureCode, "PRESERVATION_CONTRACT_BREACH");
  assert.deepEqual(damaged.execution?.postProject, original);
  assert.throws(() => planSemanticTimeline({ ...input, attachSong: true, song: { ...song, durationMs: 4500 } }), /4500/);
});

test("partial timeline adds only missing matches and preserves manually edited clips", () => {
  const input = scenario();
  const [unrelated, existing] = input.project.tracks[0].clips;
  input.project.tracks[0].clips = [existing];
  existing.timelineStartMs = 0;
  existing.timelineEndMs = 2000;
  existing.transform = { ...existing.transform, x: 14 };
  input.project.durationMs = 2000;
  input.project.audioSelection = createFullAudioSelection(0);
  const plan = planSemanticTimeline({ ...input, attachSong: false });
  if (plan.status !== "READY") return assert.fail("expected partial assembly");
  assert.deepEqual(plan.proposal.semanticReorder!.assembly!.preview.map((clip) => clip.alreadyOnTrack), [true, false]);
  let review = createHumanReviewState(plan.proposal);
  for (const entry of plan.proposal.proposalEntries) review = reviewProposalEntry(plan.proposal, review, { proposalEntryId: entry.proposalEntryId, decision: "ACCEPT" });
  const result = executeReviewedProposal({ proposal: plan.proposal, review, currentProject: input.project,
    currentAssemblyAssetIds: input.matches.map(({ video }) => video.assetId), executionUpdatedAt: "2026-11-15T00:00:00.000Z" });
  assert.equal(result.status, "EXECUTED", result.execution?.failureCode);
  assert.deepEqual(result.history.redoProject?.tracks[0].clips[0], existing);
  const reversed = planSemanticTimeline({ ...input, matches: [...input.matches].reverse(), attachSong: false });
  if (reversed.status !== "READY") return assert.fail("expected insertion and reorder");
  assert.deepEqual(reversed.proposal.compiledPlan.canonicalPlan.actions.map(({ type }) => type), ["INSERT_VIDEO_CLIP", "REORDER_CLIP"]);
  let updatedReview = createHumanReviewState(reversed.proposal);
  for (const entry of reversed.proposal.proposalEntries) {
    updatedReview = reviewProposalEntry(reversed.proposal, updatedReview, { proposalEntryId: entry.proposalEntryId, decision: "ACCEPT" });
  }
  const reordered = executeReviewedProposal({ proposal: reversed.proposal, review: updatedReview, currentProject: input.project,
    currentAssemblyAssetIds: input.matches.map(({ video }) => video.assetId), executionUpdatedAt: "2026-11-15T00:00:00.000Z" });
  assert.equal(reordered.status, "EXECUTED", reordered.execution?.failureCode);
  const moved = reordered.history.redoProject?.tracks[0].clips[1];
  assert.deepEqual(moved, { ...existing, timelineStartMs: 2000, timelineEndMs: 4000 });
  const blocked = { ...input, project: { ...input.project, captions: [{ id: "bound", text: "绑定", startMs: 0, endMs: 500, videoClipId: existing.id }] } };
  assert.throws(() => planSemanticTimeline({ ...blocked, attachSong: false }), /字幕/);
  assert.throws(() => planSemanticTimeline({ ...input, attachSong: false, externalAudio: true }), /音轨/);
  assert.throws(() => planSemanticTimeline({ ...input, attachSong: false, protectedProject: true }), /保护/);
  const other = structuredClone(input.project);
  other.tracks[0].clips.push({ ...unrelated, assetId: "untouched", timelineStartMs: 2000, timelineEndMs: 4000 });
  other.durationMs = 4000;
  assert.throws(() => planSemanticTimeline({ ...input, project: other, matches: [...input.matches].reverse(), attachSong: false }), /其他已编辑/);
});

test("new insert actions cannot be applied by the existing text AI path", () => {
  const { project, matches } = emptyTimeline();
  const value = { summary: "unsafe typed insert", actions: [
    { type: "INSERT_VIDEO_CLIP", targetId: "new-clip", assetId: matches[0].video.assetId, reason: "insert" },
  ], unsupported: [], warnings: [] };
  assert.throws(() => applyAIEditingPlan(value, { project, ownedAssetIds: new Set([matches[0].video.assetId]), audioSourceDurationMs: 0 }), /本地时间线/);
});
