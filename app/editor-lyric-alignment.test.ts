import assert from "node:assert/strict";
import { test } from "node:test";
import { alignPlainLyrics, detectLyricSpeechRegions, lyricTimingRowsInRange, splitPlainLyrics, toReviewedLyricCaptions } from "./editor-lyric-alignment.ts";
import { projectSongCaptions } from "./editor-song-range.ts";
import { segmentLyricActions } from "./editor-lyric-actions.ts";
import { parseEditorProject } from "./editor-core.ts";
import { createMedicalReviewInput } from "./test-support/editor-proposal-review-fixture.ts";

test("ordinary Chinese lyrics split by punctuation and word boundaries, preserving repetitions", () => {
  assert.deepEqual(splitPlainLyrics("展示红色画面，展示绿色画面。\n展示红色画面"), ["展示红色画面", "展示绿色画面", "展示红色画面"]);
  const dense = "问诊先把主诉理清视触叩听再加嗅诊体温脉搏呼吸血压皮肤黏膜淋巴结逐个探查";
  const split = splitPlainLyrics(dense);
  assert.ok(split.length > 1);
  assert.equal(split.join(""), dense);
});

test("timed recognition anchors extra ASR words, repeated refrains, interludes and a sustained token", () => {
  const rows = alignPlainLyrics(["看红色画面", "看绿色画面", "看红色画面"], { chunks: [
    { text: "看", timestamp: [1, 1.2] }, { text: "红色", timestamp: [1.2, 1.6] },
    { text: "别处", timestamp: [1.6, 4.2] }, { text: "看绿色画面", timestamp: [7.1, 8.2] },
    { text: "啊", timestamp: [8.2, 8.4] }, { text: "看红色画面", timestamp: [10, 11.3] },
  ] }, 13700);
  assert.equal(rows[0].startMs, null); // Incomplete repeated line cannot identify which occurrence is missing.
  assert.equal(rows[2].endMs, null);
  assert.deepEqual(rows.map(({ confirmed }) => confirmed), [false, false, false]);
  const exact = alignPlainLyrics(["看红色画面", "看绿色的画面", "看红色画面"], { chunks: [
    { text: "看", timestamp: [1, 1.2] }, { text: "红色", timestamp: [1.2, 1.6] },
    { text: "画面", timestamp: [1.6, 4.2] }, { text: "看绿色画面", timestamp: [7.1, 8.2] },
    { text: "啊", timestamp: [8.2, 8.4] }, { text: "看红色画面", timestamp: [10, 11.3] },
  ] }, 13700);
  assert.deepEqual(exact.map(({ startMs, endMs }) => [startMs, endMs]), [[1000, 4200], [7100, 8200], [10000, 11300]]);
  assert.ok(exact.every((row) => row.evidence && !row.confirmed));
});

test("same-syllable ASR substitutions preserve the user’s lyric text and the observed interval", () => {
  const [candidate] = alignPlainLyrics(["明月几时有"], { chunks: [
    { text: "明月即使有", timestamp: [0.64, 4.8] },
  ] }, 14000);
  assert.equal(candidate.text, "明月几时有");
  assert.deepEqual([candidate.startMs, candidate.endMs], [640, 4800]);
  assert.equal(candidate.confirmed, false);
});

test("missing timestamps, shared coarse timing or unrelated recognition cannot provide automatic lyric boundaries", () => {
  assert.ok(alignPlainLyrics(["展示杯子", "展示教材"], { text: "展示杯子展示教材", chunks: [
    { text: "展示杯子展示教材", timestamp: [3, 6] },
  ] }, 9000).every((row) => row.startMs === null && !row.confirmed));
  assert.equal(alignPlainLyrics(["问诊"], { chunks: [{ text: "问诊", timestamp: [1, null] }] }, 9000)[0].startMs, null);
  assert.equal(alignPlainLyrics(["问诊先把主诉理清"], { chunks: [{ text: "开始清理客厅", timestamp: [1, 2] }] }, 9000)[0].startMs, null);
});

test("only confirmed valid intervals persist, and their timing cannot follow a different song", () => {
  const digest = "a".repeat(64);
  const timing = alignPlainLyrics(["问诊", "听诊"], { chunks: [
    { text: "问诊", timestamp: [0, 1] }, { text: "听诊", timestamp: [1, 2] },
  ] }, 2000);
  assert.equal(toReviewedLyricCaptions(timing, 2000, digest).length, 0);
  const cues = toReviewedLyricCaptions(timing.map((row) => ({ ...row, confirmed: true })), 2000, digest);
  assert.equal(segmentLyricActions({ captions: cues, songDigest: digest })[1].songStartMs, 1000);
  assert.equal(segmentLyricActions({ captions: cues, songDigest: "b".repeat(64) })[1].songStartMs, undefined);
  const { project } = createMedicalReviewInput();
  project.captions = cues;
  assert.deepEqual(parseEditorProject(JSON.stringify(project))?.captions, cues);
  assert.throws(() => toReviewedLyricCaptions(timing.map((row) => ({ ...row, confirmed: true, startMs: 0 })), 2000, digest), /重叠/);
});
test("selected-range transcript keeps corrected wording and only retains wholly contained approvals", () => {
  const rows = [
    { id: "first", text: "展示红色画面", startMs: 70130, endMs: 71700, confirmed: true, edited: true },
    { id: "second", text: "展示绿色画面", startMs: 72520, endMs: 74050, confirmed: true },
  ];
  const range = { sourceDurationMs: 263240, sourceInMs: 60000, sourceOutMs: 73000 };
  const reviewed = lyricTimingRowsInRange(rows, range.sourceInMs, range.sourceOutMs);
  assert.equal(reviewed[0], rows[0]);
  assert.equal(reviewed[1].confirmed, false);
  assert.equal(rows[1].confirmed, true);
  const captions = projectSongCaptions(toReviewedLyricCaptions(reviewed, range.sourceDurationMs, "a".repeat(64)), range);
  assert.deepEqual(captions.map(({ text, startMs, endMs }) => [text, startMs, endMs]), [["展示红色画面", 10130, 11700]]);
  assert.equal(captions[0].lyricTimingSource, "USER_SET");
  assert.equal(toReviewedLyricCaptions(reviewed, range.sourceDurationMs)[0].provenance, "MANUAL");
});
test("local acoustic windows find short activity in a long selection with original offsets", () => {
  const sampleRate = 1000;
  const audio = new Float32Array(60 * sampleRate);
  audio.fill(0.1, 14100, 15600);
  const [{ startMs, endMs }] = detectLyricSpeechRegions(audio, sampleRate);
  assert.ok(startMs >= 14050 && startMs <= 14100);
  assert.ok(endMs >= 15600 && endMs <= 15640);
});
