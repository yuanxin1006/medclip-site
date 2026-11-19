import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCAL_VIDEO_SEARCH, observationOverlap, rankVideoSearch, searchSubjects, validateLocalVideoSearch,
  type LocalVideoSearchRequest } from "./editor-local-video-search.ts";
import type { FrameVisionEvidence } from "./editor/FrameVisionPanel.tsx";
import { createVisualBoundaryEvidence, type VisualBoundaryEvidence } from "./editor-visual-boundary-evidence.ts";
import { frameImageSha256 } from "../supabase/functions/_shared/ai-tasks/frame-vision-contract.ts";

const digest = "a".repeat(64);
const requirement = "找到保温杯和讲授屏幕的片段，再接上展示教材书页的片段。";

test("parses ordered visual subjects and excludes negated words", () => {
  assert.deepEqual(searchSubjects(requirement), ["保温杯和讲授屏幕", "教材书页"]);
  assert.throws(() => searchSubjects("水杯然后教材然后屏幕"));
  assert.equal(observationOverlap("保温杯", "没有保温杯，背景是白色墙壁。"), 0);
});

async function frame(n: number) {
  const image = "data:image/jpeg;base64," + btoa(String.fromCharCode(255, 216, n, 255, 217));
  return { assetId: "asset", frameId: "frame-" + n, sourceTimeMs: n, requestedTimeMs: n,
    image, jpegSha256: await frameImageSha256(image) };
}

test("separate v1 interface enforces frame count, exact digest, chronology and payload budget", async () => {
  const frames = await Promise.all(Array.from({ length: 8 }, (_, i) => frame(i + 1)));
  const request: LocalVideoSearchRequest = { version: LOCAL_VIDEO_SEARCH.version, assetId: "asset", sourceAssetDigest: digest,
    durationMs: 10_000, requirement, frames };
  assert.ok(await validateLocalVideoSearch(request) < LOCAL_VIDEO_SEARCH.maxRequestBytes);
  await assert.rejects(validateLocalVideoSearch({ ...request, frames: [...frames, await frame(9)] }), /预算/);
  await assert.rejects(validateLocalVideoSearch({ ...request, frames: [...frames].reverse() }), /无效/);
  await assert.rejects(validateLocalVideoSearch({ ...request, frames: [{ ...frames[0], jpegSha256: "0".repeat(64) }] }), /无效/);
  await assert.rejects(validateLocalVideoSearch({ ...request, frames: [{ ...frames[0], image: "data:image/jpeg;base64," + "a".repeat(65_536) }] }), /无效/);
});

const request: LocalVideoSearchRequest = { version: LOCAL_VIDEO_SEARCH.version, durationMs: 10_000,
  assetId: "asset", sourceAssetDigest: digest, requirement, frames: [] };
const observation: FrameVisionEvidence = { assetId: "asset", sourceUrl: "blob:fixture", ownerUserId: "owner",
  requestId: "stored", sourceAssetDigest: digest, source: "LIVE_UPSTREAM", observations: [
    { frameId: "first", sourceSampleTimeMs: 1300, description: "保温杯放在桌面，旁边是讲授屏幕。", uncertainty: "型号未知" },
    { frameId: "second", sourceSampleTimeMs: 7100, description: "一本打开的教材书页，印刷文字可见。", uncertainty: "具体页码不清楚" },
  ] };
const baseBoundary = createVisualBoundaryEvidence({ assetId: "asset", revision: digest, durationMs: 10_000 }, undefined, "fixture");
const boundaryEvidence: VisualBoundaryEvidence = {
  ...baseBoundary, coverage: { ...baseBoundary.coverage, status: "sampled" }, boundaries: [
    { status: "candidate-only", classification: "possible-gradual-or-continuous",
      range: { startMs: 3550, endMs: 5000 }, before: { requestedTimeMs: 3550, sourceTimeMs: 3550 },
      after: { requestedTimeMs: 5000, sourceTimeMs: 5000 }, uncertaintyMs: 725, reason: "fixture",
      metrics: { combinedDistance: 0.3, meanLuminanceDistance: 0.2, rgbHistogramDistance: 0.2,
        spatialColorDistance: 0.3, spatialColorStructureDistance: 0.3, spatialLuminanceDistance: 0.3 } },
  ],
};

test("ranks stored observations with independent change evidence, keeps bounds unverified", () => {
  const input = { request, boundaryEvidence, frames: [], observation, ownerUserId: "owner", classifierSource: "LOCAL_CLIP" as const };
  const located = rankVideoSearch(input);
  assert.deepEqual(located.hits.map((hit) => [hit?.sourceTimeMs, hit?.source]), [[1300, "LIVE_UPSTREAM"], [7100, "LIVE_UPSTREAM"]]);
  assert.deepEqual(located.boundary, { startMs: 3550, endMs: 5000, estimateMs: 4275, confidence: "low", classification: "possible-gradual-or-continuous" });
  assert.equal(rankVideoSearch({ ...input, boundaryEvidence: { ...boundaryEvidence, boundaries: [] } }).boundary, null);
  assert.deepEqual(rankVideoSearch({ ...input, ownerUserId: "other" }).hits, [null, null]);
  assert.deepEqual(rankVideoSearch({ ...input, request: { ...request, sourceAssetDigest: "b".repeat(64) } }).hits, [null, null]);
});

test("offline fixture results remain separate and cannot supply a missing boundary", async () => {
  const first = { ...await frame(2), predictions: [{ label: "an insulated tumbler or mug and a screen displaying lecture slides", score: 0.9 }] };
  const second = { ...await frame(8), predictions: [{ label: "an open textbook with printed pages", score: 0.9 }] };
  const result = rankVideoSearch({ request, boundaryEvidence: { ...boundaryEvidence, boundaries: [] }, frames: [first, second],
    classifierSource: "OFFLINE_FIXTURE" });
  assert.deepEqual(result.hits.map((hit) => hit?.source), ["OFFLINE_FIXTURE", "OFFLINE_FIXTURE"]);
  assert.deepEqual(result.reviewWindow, { startMs: 2, endMs: 8 });
  assert.equal(result.boundary, null);
});
