import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseSubtitleFile } from "./editor-captions.ts";
import { isTimedMatchSegment, timedSplitFits, videoMatchSegments } from "./editor-text-video-match.ts";
import { LOCAL_VIDEO_SEARCH, rankVideoSubject } from "./editor-local-video-search.ts";
import { createVisualBoundaryEvidence } from "./editor-visual-boundary-evidence.ts";
import { createMedicalReviewInput } from "./test-support/editor-proposal-review-fixture.ts";
import type { FrameVisionEvidence } from "./editor/FrameVisionPanel.tsx";

const srt = readFileSync(new URL("../b2-api-2b-local/fixtures/text-video-match-original.srt", import.meta.url), "utf8");
const captions = parseSubtitleFile(srt, "text-video-match-original.srt", 10_000).captions;
const common = { requirement: "", captions, lyrics: "", useCaptionTimesForLyrics: false };
const digest = "a".repeat(64);

test("timed subtitles and explicitly timed lyrics use original cue IDs and timestamps", () => {
  const subtitleRows = videoMatchSegments({ ...common, mode: "subtitles" });
  assert.deepEqual(subtitleRows.map(({ startMs, endMs }) => [startMs, endMs]), [[500, 3800], [5600, 8200]]);
  assert.deepEqual(videoMatchSegments({ ...common, mode: "lyrics", useCaptionTimesForLyrics: true }), subtitleRows);
  const lyrics = videoMatchSegments({ ...common, mode: "lyrics", lyrics: "屏上讲授\n翻开教材看文字" });
  assert.equal(lyrics.length, 2);
  assert.ok(lyrics.every((row) => !isTimedMatchSegment(row) && !("startMs" in row)));
});

test("ranking distinguishes lecture, book and unsupported content in the same teaching context", () => {
  const evidence: FrameVisionEvidence = { assetId: "asset", sourceUrl: "blob:fixture", ownerUserId: "owner", requestId: "test",
    sourceAssetDigest: digest, source: "LIVE_UPSTREAM", observations: [
      { frameId: "lecture", sourceSampleTimeMs: 1500, description: "保温杯在桌上，右侧屏幕播放讲解类画面。", uncertainty: "只见屏幕" },
      { frameId: "book", sourceSampleTimeMs: 6500, description: "打开的教材书页和印刷文字。", uncertainty: "内容不能辨清" },
    ] };
  const input = { request: { version: LOCAL_VIDEO_SEARCH.version, assetId: "asset", sourceAssetDigest: digest, durationMs: 10_000,
    requirement: "测试", frames: [] }, frames: [], observation: evidence, ownerUserId: "owner", classifierSource: "LOCAL_CLIP" as const,
    boundaryEvidence: createVisualBoundaryEvidence({ assetId: "asset", revision: digest, durationMs: 10_000 }, undefined, "fixture") };
  assert.equal(rankVideoSubject("展示讲授知识的画面", input)[0]?.frameId, "lecture");
  assert.equal(rankVideoSubject("展示打开的教材书页", input)[0]?.frameId, "book");
  assert.deepEqual(rankVideoSubject("老师进行操作演示", input), []);
  assert.deepEqual(rankVideoSubject("夜空中的火箭发射", input), []);
  assert.deepEqual(rankVideoSubject("展示打开的教材书页", { ...input, ownerUserId: "other" }), []);
});

test("timed split blocks a cue that crosses the confirmed source cut and preserves offsets", () => {
  const segments = videoMatchSegments({ ...common, mode: "subtitles" }).filter(isTimedMatchSegment);
  const seed = createMedicalReviewInput().project.tracks[0].clips[0];
  const clip = { ...seed, sourceInMs: 0, sourceOutMs: 10_000, timelineStartMs: 0, timelineEndMs: 10_000 };
  assert.equal(timedSplitFits(clip, [{ startMs: 0, endMs: 4200 }, { startMs: 4200, endMs: 10_000 }], segments), true);
  assert.equal(timedSplitFits(clip, [{ startMs: 0, endMs: 3000 }, { startMs: 3000, endMs: 10_000 }], segments), false);
  assert.equal(timedSplitFits({ ...clip, timelineStartMs: 600, timelineEndMs: 10_600 },
    [{ startMs: 0, endMs: 4200 }, { startMs: 4200, endMs: 10_000 }], segments), false);
});
