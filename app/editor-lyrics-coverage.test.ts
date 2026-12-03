import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeCurrentSongCaptions, projectSongCaptions, audioSelectionForSong, selectedLyricSong } from "./editor-song-range.ts";
import { buildLyricsCoverage, planLyricsSpeeds, type LyricsCoverageRequest } from "./editor-lyrics-coverage.ts";
import { planLyricsCoverageTimeline } from "./editor-semantic-reorder.ts";
import { createHumanReviewState, executeReviewedProposal, reviewProposalEntry } from "./editor-proposal-review.ts";
import { segmentLyricActions } from "./editor-lyric-actions.ts";
import { createMedicalReviewInput } from "./test-support/editor-proposal-review-fixture.ts";
import type { TimelineCaption } from "./editor-core.ts";
import type { LyricClipSelection } from "./editor-lyric-windows.ts";

const digest = "b".repeat(64);
const range = { sourceDurationMs: 263000, sourceInMs: 60000, sourceOutMs: 120000 };
const original: TimelineCaption[] = [
  { id: "intro", text: "开场", startMs: 59000, endMs: 60800, provenance: "IMPORTED_SRT", lyricSongDigest: digest },
  { id: "match", text: "听诊", startMs: 70000, endMs: 71000, provenance: "REVIEWED_LYRIC", lyricSongDigest: digest, lyricTextSource: "USER_ORIGINAL" },
  { id: "missing", text: "为爱坚守", startMs: 84000, endMs: 88000, provenance: "REVIEWED_LYRIC", lyricSongDigest: digest },
  { id: "outside", text: "离开", startMs: 122000, endMs: 124000, provenance: "REVIEWED_LYRIC", lyricSongDigest: digest },
];

test("the effective song maps absolute cues once and preserves outside lyrics and user edits", () => {
  const selected = audioSelectionForSong(60000, range);
  const song = selectedLyricSong({ id: "song", name: "demo", duration: 263, url: "blob:demo", digest }, selected);
  assert.ok(song);
  assert.notEqual(song.revision, selectedLyricSong({ ...song, duration: 263 }, audioSelectionForSong(59000, { ...range, sourceOutMs: 119000 }))?.revision);
  const relative = projectSongCaptions(original, range);
  assert.deepEqual(relative.map(({ startMs, endMs, needsReview }) => [startMs, endMs, needsReview]),
    [[0, 800, true], [10000, 11000, false], [24000, 28000, false]]);
  assert.deepEqual(projectSongCaptions(relative, range, 2500).map(({ startMs, endMs }) => [startMs, endMs]),
    [[2500, 3300], [12500, 13500], [26500, 30500]]);
  const edited = relative.map(cue => cue.id === "match" ? { ...cue, startMs: 10100, text: "听诊检查" } : cue);
  const retained = mergeCurrentSongCaptions(original, edited, 60000);
  assert.deepEqual(retained.map(cue => [cue.id, cue.text, cue.startMs]), [
    ["intro", "开场", 59000], ["match", "听诊检查", 70100], ["missing", "为爱坚守", 84000], ["outside", "离开", 122000],
  ]);
  assert.equal(retained[1].lyricTextSource, "USER_REVISED");
  assert.equal(retained[1].lyricTimingSource, "USER_SET");
});

function fixture(mode: LyricsCoverageRequest["mode"]) {
  const { project } = createMedicalReviewInput();
  project.tracks = [{ id: "video-main", type: "video", name: "主视频", clips: [] }, { id: "audio-main", type: "audio", name: "主音频", clips: [] }];
  project.assets = [];
  project.audioSelection = audioSelectionForSong(60000, range);
  project.primarySongAssetId = null;
  project.durationMs = 60000;
  project.captions = mode === "timed" ? projectSongCaptions(original, range) : [];
  const targets = mode === "timed" ? segmentLyricActions({ captions: project.captions, songDigest: digest })
    : segmentLyricActions({ text: "听诊\n为爱坚守" });
  const target = targets.find(row => row.actionConcept === "听诊")!;
  const library = Array.from({ length: 8 }, (_, index) => ({ assetId: "v" + index, name: "video-" + index,
    sourceUrl: "blob:video-" + index, digest: index.toString(16).repeat(64), durationMs: 10000 }));
  const match: LyricClipSelection = { id: "window", target, video: library[1], hit: { subject: "听诊", frameId: "frame",
    sourceTimeMs: 2400, source: "LOCAL_CLIP", score: 0.8 }, windowInMs: 1000, windowOutMs: 4000,
  sourceInMs: 2000, sourceOutMs: 3000, rangeReviewed: true, boundary: "sample-neighborhood", extraFrameIds: [] };
  const song = { audioId: "song", sourceUrl: "blob:song", name: "test.wav", digest, range, durationMs: 60000, timing: [] };
  const request: LyricsCoverageRequest = { mode, targets, library, selections: [match], fill: "continue" };
  return { project, request, song, requirement: "匹配已有画面", externalAudio: true, protectedProject: false, attachSong: true, fromLibrary: true };
}

test("ordinary footage fills interludes without shifting or impersonating timed matches", () => {
  const { request } = fixture("timed");
  const coverage = buildLyricsCoverage(request, 60000);
  assert.equal(coverage.gaps.length, 0);
  assert.deepEqual(coverage.clips.filter(row => row.semantic).map(row => [row.startMs, row.endMs]), [[10000, 11000]]);
  const continuation = coverage.clips.find(row => row.startMs === 11000)!;
  assert.equal(continuation.video.assetId, "v1");
  assert.equal(continuation.sourceInMs, 3000);
  assert.equal(continuation.semantic, undefined);
  assert.ok(coverage.unmatched.some(row => row.lyricText === "为爱坚守"));
  for (const [i, clip] of coverage.clips.entries()) {
    assert.equal(clip.endMs - clip.startMs, clip.sourceOutMs - clip.sourceInMs);
    assert.equal(clip.startMs, i ? coverage.clips[i - 1].endMs : 0);
    assert.ok(coverage.clips.slice(i + 1).every(next => next.video.digest !== clip.video.digest
      || next.sourceInMs >= clip.sourceOutMs || next.sourceOutMs <= clip.sourceInMs));
  }
  const excluded = buildLyricsCoverage({ ...request, excludedFillAssetIds: ["v1"] }, 60000);
  assert.equal(excluded.gaps.length, 0);
  assert.ok(excluded.clips.every((clip) => clip.semantic || clip.video.assetId !== "v1"));
  const short = { ...request, library: request.library.slice(0, 2) };
  assert.deepEqual(buildLyricsCoverage(short, 60000).gaps, [{ startMs: 20000, endMs: 60000 }]);
  assert.throws(() => planLyricsCoverageTimeline({ ...fixture("timed"), request: short }), /无法填满/);
});

for (const mode of ["timed", "order"] as const) {
  test(mode + " plan commits the exact ranged song and all reviewed inserts in a single history record", () => {
    const input = fixture(mode);
    assert.throws(() => planLyricsCoverageTimeline({ ...input, protectedProject: true }), /保护/);
    const plan = planLyricsCoverageTimeline(input);
    assert.equal(plan.status, "READY");
    if (plan.status !== "READY") return;
    const { proposal } = plan;
    const entries = proposal.proposalEntries;
    const before = structuredClone(input.project);
    const owned = [...input.request.library.map(row => row.assetId), "song"];
    let review = createHumanReviewState(proposal);
    for (const entry of entries) review = reviewProposalEntry(proposal, review, { proposalEntryId: entry.proposalEntryId, decision: "ACCEPT" });
    assert.deepEqual(input.project, before);
    const reject = reviewProposalEntry(proposal, review, { proposalEntryId: entries[0].proposalEntryId, decision: "REJECT" });
    const execute = (decision: typeof review, currentProject = input.project) => executeReviewedProposal({
      proposal, review: decision, currentProject, currentAssemblyAssetIds: owned, executionUpdatedAt: "2026-11-15T00:00:00.000Z",
    });
    assert.equal(execute(reject).history.shouldRecord, false);
    assert.throws(() => execute(review, { ...input.project, audioSelection: audioSelectionForSong(59000, { ...range, sourceOutMs: 119000 }) }));
    const result = execute(review);
    assert.equal(result.status, "EXECUTED", result.execution?.failureCode);
    assert.deepEqual(result.history.undoProject, before);
    const after = result.history.redoProject!;
    assert.deepEqual(after.audioSelection, before.audioSelection);
    assert.deepEqual(after.captions, before.captions);
    assert.equal(after.durationMs, 60000);
    assert.equal(after.primarySongAssetId, "song");
    assert.equal(after.tracks[0].clips.at(-1)?.timelineEndMs, 60000);
    assert.equal(proposal.semanticReorder?.song?.timing.length, mode === "timed" ? 1 : 0);
  });
}

test("partial coverage reports exhausted footage and only explicitly approved material can replay once", () => {
  const input = fixture("order");
  const [a,b] = input.request.library;
  const request: LyricsCoverageRequest = { ...input.request, selections: [], library: [a,b] };
  const partial = buildLyricsCoverage(request, 23000);
  assert.deepEqual(partial.gaps, [{ startMs: 20000, endMs: 23000 }]);
  assert.equal(partial.remainingUnusedMs, 0);
  const approved = { ...request, approvedReuseAssetIds: [a.assetId] };
  const complete = buildLyricsCoverage(approved, 23000);
  assert.equal(complete.gaps.length, 0);
  assert.deepEqual(complete.clips.filter(clip => clip.reused).map(clip => [clip.video.assetId,clip.sourceInMs,clip.sourceOutMs]), [[a.assetId,0,3000]]);
  assert.equal(buildLyricsCoverage(approved, 41000).clips.filter(clip => clip.reused).length, 1);
  const song = {...input.song, durationMs: 23000, range: {...range,sourceOutMs:83000}};
  const project = {...input.project, audioSelection: audioSelectionForSong(23000,song.range), durationMs:23000};
  assert.throws(()=>planLyricsCoverageTimeline({...input,project,song,request}),/无法填满/);
  const plan = planLyricsCoverageTimeline({...input,project,song,request:approved});
  assert.equal(plan.status,"READY");
  if(plan.status!=="READY")return;
  let state=createHumanReviewState(plan.proposal);
  for(const entry of plan.proposal.proposalEntries)state=reviewProposalEntry(plan.proposal,state,{proposalEntryId:entry.proposalEntryId,decision:"ACCEPT"});
  const applied=executeReviewedProposal({proposal:plan.proposal,review:state,currentProject:project,currentAssemblyAssetIds:[a.assetId,b.assetId,song.audioId],executionUpdatedAt:"2026-11-15T00:00:00.000Z"});
  assert.equal(applied.status,"EXECUTED");
  assert.equal(applied.history.redoProject?.tracks[0].clips.at(-1)?.timelineEndMs,23000);
});

test("ordinary speed allocation closes the deficit without moving a timed medical shot", () => {
  const input = fixture("timed");
  const localRange = {...range,sourceOutMs:93000};
  const library = input.request.library.slice(0,3);
  const request = {...input.request,library,speedFill:"video" as const};
  const summary = planLyricsSpeeds(request,33000);
  assert.equal(summary.gaps.length,0);
  const observed = summary.clips.find(clip=>clip.semantic)!;
  assert.deepEqual([observed.startMs,observed.endMs,observed.playbackRate],[10000,11000,undefined]);
  assert.ok(summary.clips.filter(clip=>clip.playbackRate).length>1);
  const song = {...input.song,durationMs:33000,range:localRange};
  const project = {...input.project,durationMs:33000,audioSelection:audioSelectionForSong(33000,localRange)};
  const plan = planLyricsCoverageTimeline({...input,song,project,request});
  assert.equal(plan.status,"READY");
  if(plan.status!=="READY")return;
  assert.ok(plan.proposal.compiledPlan.canonicalPlan.actions.some(action=>action.type==="SET_CLIP_PLAYBACK_SPEED"));
  assert.deepEqual(plan.proposal.semanticReorder?.song?.timing.map(cue=>cue.cueId),["match"]);
});

test("consent-gated song mapping preserves the selected source and rejects previously locked timed shots",()=>{
  const input=fixture("timed");
  const library=input.request.library.slice(0,4).map(video=>({...video,durationMs:14750}));
  const request={...input.request,library,selections:[],speedFill:"song" as const,songTimingReviewed:true};
  assert.match(planLyricsSpeeds(request,60000).speedBlocker??"",/明确允许/);
  assert.throws(()=>planLyricsCoverageTimeline({...input,request:{...input.request,speedFill:"song",allowSongSpeed:true}}),/已锁定/);
  const project={...input.project,captions:input.project.captions.filter(cue=>!cue.needsReview)};
  const plan=planLyricsCoverageTimeline({...input,project,request:{...request,allowSongSpeed:true}});
  assert.equal(plan.status,"READY");
  if(plan.status!=="READY")return;
  let review=createHumanReviewState(plan.proposal);
  for(const entry of plan.proposal.proposalEntries)review=reviewProposalEntry(plan.proposal,review,{proposalEntryId:entry.proposalEntryId,decision:"ACCEPT"});
  const result=executeReviewedProposal({proposal:plan.proposal,review,currentProject:project,currentAssemblyAssetIds:[...library.map(v=>v.assetId),"song"],executionUpdatedAt:"2026-11-15T00:00:00.000Z"});
  assert.equal(result.status,"EXECUTED");
  const after=result.history.redoProject!;
  assert.deepEqual(after.audioSelection,project.audioSelection);
  assert.equal(after.primarySongPlaybackRate,60000/59000);
  assert.equal(after.durationMs,59000);
  assert.equal(after.captions[0].startMs,9833);
  assert.equal(after.captions[0].lyricSourceStartMs,70000);
  assert.deepEqual(result.history.undoProject,project);
});

test("a 256 ms tail can be distributed without adding clips or disturbing the locked cue",()=>{
  const input=fixture("timed");
  const library=input.request.library.map((video,i)=>({...video,durationMs:i<6?7000:i===6?7199:6413}));
  const cue={...input.project.captions[1],startMs:0,endMs:1000};
  const target=segmentLyricActions({captions:[cue],songDigest:digest})[0];
  const locked:LyricClipSelection={...input.request.selections[0],video:library[0],target,
    hit:{...input.request.selections[0].hit,sourceTimeMs:700},windowInMs:0,sourceInMs:0,sourceOutMs:1000};
  const request:LyricsCoverageRequest={...input.request,library,targets:[target],selections:[locked],speedFill:"video"};
  const before=planLyricsSpeeds(request,69520);
  assert.deepEqual(before.gaps,[{startMs:69264,endMs:69520}]);
  assert.equal(before.remainingUnusedMs,0);
  assert.ok(before.tailAdjustment?.available);
  const allowed={...request,allowTailSpeedAdjustment:true};
  const after=planLyricsSpeeds(allowed,69520);
  assert.deepEqual(after.gaps,[]);
  assert.deepEqual(after.clips[0],before.clips[0]);
  assert.deepEqual(after.clips.map(c=>[c.video.assetId,c.sourceInMs,c.sourceOutMs]),before.clips.map(c=>[c.video.assetId,c.sourceInMs,c.sourceOutMs]));
  assert.ok(after.clips.slice(1).every(c=>c.playbackRate!>=0.78&&c.playbackRate!<0.8));
  assert.equal(after.songRate,1);
  const extendedRange={...range,sourceOutMs:129520};
  const song={...input.song,durationMs:69520,range:extendedRange};
  const project={...input.project,durationMs:69520,audioSelection:audioSelectionForSong(69520,extendedRange),captions:[cue]};
  assert.throws(()=>planLyricsCoverageTimeline({...input,project,song,request}),/无法填满/);
  assert.throws(()=>planLyricsCoverageTimeline({...input,project:{...project,captions:[{...cue,videoClipId:"locked-caption"}]},song,request:allowed}),/画面绑定/);
  assert.equal(planLyricsCoverageTimeline({...input,project,song,request:allowed}).status,"READY");
  const onlyLocked=planLyricsSpeeds({...allowed,fill:"off"},1256);
  assert.equal(onlyLocked.tailAdjustment?.available,false);
  assert.deepEqual(onlyLocked.gaps,[{startMs:1000,endMs:1256}]);
});

test('existing ASR timing survives semantic coverage review and canonical execution without being relabelled',()=>{
 const input=fixture('timed');const cue={...input.project.captions.find(c=>c.id==='match')!,provenance:'ASR' as const,needsReview:true};
 input.project.captions=[cue];
 const target=segmentLyricActions({captions:[cue],songDigest:digest,useExistingTiming:true})[0];
 input.request={...input.request,targets:[target],selections:[{...input.request.selections[0],target}]};
 const plan=planLyricsCoverageTimeline(input);assert.equal(plan.status,'READY');if(plan.status!=='READY')return;
 let review=createHumanReviewState(plan.proposal);
 for(const entry of plan.proposal.proposalEntries)review=reviewProposalEntry(plan.proposal,review,{proposalEntryId:entry.proposalEntryId,decision:'ACCEPT'});
 const result=executeReviewedProposal({proposal:plan.proposal,review,currentProject:input.project,currentAssemblyAssetIds:[...input.request.library.map(v=>v.assetId),'song'],executionUpdatedAt:'2026-12-03T00:00:00.000Z'});
 assert.equal(result.status,'EXECUTED',result.execution?.failureCode);
 assert.deepEqual(result.history.undoProject,input.project);assert.deepEqual(result.history.redoProject?.captions,[cue]);
 assert.equal(result.history.redoProject?.tracks[0].clips.at(-1)?.timelineEndMs,60000);
 const invalid={...input.request.selections[0],sourceOutMs:999999};assert.throws(()=>planLyricsSpeeds({...input.request,selections:[invalid]},60000),/源范围/);
});
