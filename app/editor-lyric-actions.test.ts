import assert from "node:assert/strict";
import { test } from "node:test";
import { createFullAudioSelection } from "./editor-core.ts";
import { segmentLyricActions, looksLikeLyricActions } from "./editor-lyric-actions.ts";
import { fitsLyricWindow, rankLyricWindows, type LyricClipSelection } from "./editor-lyric-windows.ts";
import { LOCAL_VIDEO_SEARCH, observationOverlap } from "./editor-local-video-search.ts";
import { createVisualBoundaryEvidence } from "./editor-visual-boundary-evidence.ts";
import { planLyricTimeline } from "./editor-semantic-reorder.ts";
import { createHumanReviewState, executeReviewedProposal, reviewProposalEntry } from "./editor-proposal-review.ts";
import { createMedicalReviewInput } from "./test-support/editor-proposal-review-fixture.ts";
import type { IndexedVideo } from "./editor-multi-video-match.ts";

test("continuous lyrics expand procedural phrases while abstract text and negative mentions remain unsupported", () => {
  const lyrics = "问诊先把主诉理清视触叩听再加嗅诊体温脉搏呼吸血压皮肤黏膜 淋巴结逐个探查";
  assert.ok(looksLikeLyricActions(lyrics));
  assert.deepEqual(segmentLyricActions({ text: lyrics }).map(({ actionConcept }) => actionConcept),
    ["问诊", "视诊", "触诊", "叩诊", "听诊", "嗅诊", "测体温", "测脉搏", "观察呼吸", "测血压", "皮肤检查", "黏膜检查", "淋巴结触诊"]);
  assert.equal(segmentLyricActions({ text: "病症纷繁；为爱坚守；没有进行听诊" }).filter((row) => row.actionConcept).length, 0);
  assert.equal(observationOverlap("听诊", "桌上有听诊器，未见进行听诊"), 0);
  assert.ok(observationOverlap("听诊", "听诊器的胸件贴在胸前") > 0);
  assert.equal(segmentLyricActions({ captions: [{ id: "asr", text: "听诊", startMs: 200, endMs: 1200, provenance: "ASR" }] })[0].songStartMs, undefined);
});

function scenario() {
  const { project } = createMedicalReviewInput();
  project.tracks = [{ id: "video-main", type: "video", name: "主视频", clips: [] }, { id: "audio-main", type: "audio", name: "主音频", clips: [] }];
  project.assets = [];
  project.audioSelection = createFullAudioSelection(0);
  project.durationMs = 2000;
  project.captions = [
    { id: "one", text: "问诊", startMs: 0, endMs: 1000, provenance: "IMPORTED_SRT" },
    { id: "two", text: "听诊", startMs: 1000, endMs: 2000, provenance: "IMPORTED_SRT" },
  ];
  const targets = segmentLyricActions({ captions: project.captions });
  const video = { assetId: "source-video", digest: "a".repeat(64), name: "demo", sourceUrl: "blob:demo", durationMs: 8500 };
  const frames = [1000, 5200].map((sourceTimeMs, i) => ({ assetId: video.assetId, frameId: "frame-" + (i + 1),
    requestedTimeMs: sourceTimeMs, sourceTimeMs, jpegSha256: video.digest, image: "",
    predictions: [{ label: i ? "a clinician holding a stethoscope chestpiece against a patient's body" :
      "a clinician and a patient seated facing each other and conversing", score: 0.72, cosineSimilarity: 0.31 }] }));
  const index: IndexedVideo = {
    video, result: { request: { version: LOCAL_VIDEO_SEARCH.version, assetId: video.assetId, sourceAssetDigest: video.digest,
      durationMs: video.durationMs, requirement: "听诊", frames }, requestBytes: 0,
      boundaryEvidence: createVisualBoundaryEvidence({ assetId: video.assetId, revision: video.digest, durationMs: video.durationMs }, undefined, "fixture"),
      hits: [], boundary: null, reviewWindow: null, singleReviewRange: null, frames, clipError: false, elapsedMs: 0 },
  };
  const selections = targets.map((target, i): LyricClipSelection => {
    const candidate = rankLyricWindows(target, [index])[0];
    assert.ok(candidate, "independent candidate required for each cue");
    return { ...candidate, target, sourceInMs: i ? 5000 : 400, sourceOutMs: i ? 6000 : 1400, rangeReviewed: true };
  });
  const song = { audioId: "local-song", sourceUrl: "blob:song", name: "song.wav", digest: "b".repeat(64), durationMs: 2000, timing: [] };
  return { project, selections, song, requirement: "按时间匹配", protectedProject: false, externalAudio: true, attachSong: true, fromLibrary: true };
}

test("an empty video track accepts two non-overlapping ranges of the same video through one reviewed transaction", () => {
  const input = scenario();
  assert.ok(input.selections.every(fitsLyricWindow));
  const plan = planLyricTimeline(input);
  if (plan.status !== "READY") return assert.fail("expected plan");
  const { proposal } = plan;
  const before = structuredClone(input.project);
  let review = createHumanReviewState(proposal);
  for (const entry of proposal.proposalEntries) review = reviewProposalEntry(proposal, review, { proposalEntryId: entry.proposalEntryId, decision: "ACCEPT" });
  assert.deepEqual(input.project, before);
  const executed = executeReviewedProposal({ proposal, review, currentProject: input.project,
    currentAssemblyAssetIds: ["source-video", "local-song"], executionUpdatedAt: "2026-11-15T00:00:00.000Z" });
  assert.equal(executed.status, "EXECUTED", executed.execution?.failureCode);
  assert.deepEqual(executed.history.undoProject, before);
  const after = executed.history.redoProject!;
  assert.deepEqual(after.captions, before.captions);
  assert.deepEqual(after.audioSelection, createFullAudioSelection(2000));
  assert.deepEqual(after.tracks[0].clips.map((clip) => [clip.assetId, clip.sourceInMs, clip.sourceOutMs, clip.timelineStartMs, clip.timelineEndMs]), [
    ["source-video", 400, 1400, 0, 1000], ["source-video", 5000, 6000, 1000, 2000],
  ]);
  const rejected = reviewProposalEntry(proposal, review, { proposalEntryId: proposal.proposalEntries[0].proposalEntryId, decision: "REJECT" });
  assert.equal(executeReviewedProposal({ proposal, review: rejected, currentProject: input.project,
    currentAssemblyAssetIds: ["source-video", "local-song"], executionUpdatedAt: "2026-11-15T00:00:00.000Z" }).history.shouldRecord, false);
});

test("missing cues, speculative ranges, protected projects and overlapping reused footage block publication", () => {
  const input = scenario();
  assert.throws(() => planLyricTimeline({ ...input, selections: input.selections.slice(0, 1) }), /未匹配/);
  assert.throws(() => planLyricTimeline({ ...input, protectedProject: true }), /保护/);
  assert.throws(() => planLyricTimeline({ ...input, song: { ...input.song, durationMs: 2400 } }), /未覆盖/);
  const overlap = { ...input.selections[1], windowInMs: 0, hit: { ...input.selections[1].hit, sourceTimeMs: 800 }, sourceInMs: 400, sourceOutMs: 1400 };
  assert.throws(() => planLyricTimeline({ ...input, selections: [input.selections[0], overlap] }), /重复/);
  assert.equal(fitsLyricWindow({ ...input.selections[0], sourceOutMs: 1500 }), false);
});
