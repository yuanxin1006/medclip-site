import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET,
  MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET,
  MAX_SCENE_CHANGE_SIGNATURE_MEMORY_BYTES,
  detectVideoSceneChanges,
} from "./editor-scene-change-detection.ts";
import {
  createCoarseFrameSampleTimes,
  createVisualFrameSignature,
  type FrameSample,
  type VisualFrameSignature,
  type VisualFrameSample,
} from "./editor-video-sampling.ts";

const assetId = "scene-fixture";

function imageSignature(
  pixelAt: (x: number, y: number) => readonly [number, number, number],
): VisualFrameSignature {
  const pixels = new Uint8ClampedArray(64 * 64 * 4);
  for (let y = 0; y < 64; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const [red, green, blue] = pixelAt(x, y);
      const index = (y * 64 + x) * 4;
      pixels[index] = red;
      pixels[index + 1] = green;
      pixels[index + 2] = blue;
      pixels[index + 3] = 255;
    }
  }
  return createVisualFrameSignature(pixels);
}

const colors: readonly (readonly [number, number, number])[] = [
  [220, 25, 25],
  [25, 210, 35],
  [25, 40, 220],
  [220, 210, 25],
  [210, 25, 200],
  [20, 210, 210],
];

function solid(color: readonly [number, number, number]): VisualFrameSignature {
  return imageSignature(() => color);
}

function sampleAt(requestedTimeMs: number, signature: VisualFrameSignature): FrameSample {
  return Object.freeze({
    assetId,
    sourceTimeMs: requestedTimeMs,
    requestedTimeMs,
    image: "fixture-frame",
    visualSignature: signature,
  });
}

async function detect(input: {
  durationMs: number;
  signatureAt: (timeMs: number) => VisualFrameSignature;
  clipLabel?: (timeMs: number) => string;
  failedTimes?: readonly number[];
}) {
  const coarseTimes = createCoarseFrameSampleTimes(input.durationMs, true);
  const seedSamples = coarseTimes.map((timeMs) => sampleAt(timeMs, input.signatureAt(timeMs)));
  const clipEvidence = input.clipLabel
    ? coarseTimes.map((requestedTimeMs) => Object.freeze({
      requestedTimeMs,
      topLabel: input.clipLabel!(requestedTimeMs),
      topScore: 0.74,
      runnerUpLabel: "unrelated second label",
      runnerUpScore: 0.2,
    }))
    : [];
  const batches: number[][] = [];
  const result = await detectVideoSceneChanges({
    assetId,
    assetDurationMs: input.durationMs,
    seedSamples,
    clipEvidence,
    captureFrames: async (times, signal): Promise<readonly VisualFrameSample[]> => {
      assert.equal(signal.aborted, false);
      assert.ok(times.length <= 14);
      batches.push([...times]);
      return times
        .filter((time) => !input.failedTimes?.includes(time))
        .map((requestedTimeMs) => Object.freeze({
          assetId,
          requestedTimeMs,
          sourceTimeMs: requestedTimeMs,
          visualSignature: input.signatureAt(requestedTimeMs),
        }));
    },
  });
  return { result, batches };
}

test("independent visual evidence finds the known 4,125 ms cut despite an unchanged CLIP label", async () => {
  const red = solid(colors[0]);
  const blue = solid(colors[2]);
  const { result } = await detect({
    durationMs: 10_000,
    signatureAt: (timeMs) => timeMs < 4_125 ? red : blue,
    clipLabel: () => "same CLIP dominant concept on both sides",
  });
  const candidate = result.candidates.find((item) =>
    item.classification === "abrupt-visual-change"
    && item.candidateRange.startMs <= 4_125
    && item.candidateRange.endMs >= 4_125);
  assert.ok(candidate, JSON.stringify(result.candidates));
  assert.ok(candidate.timeUncertaintyMs <= 180, `${candidate.timeUncertaintyMs}ms`);
  assert.equal(candidate.boundaryType, "inferred");
  assert.equal(candidate.clipAuxiliary?.topLabelChanged, false);
  assert.equal(candidate.clipAuxiliary?.scoreInterpretation, "relative-to-label-set; not calibrated accuracy");
  assert.equal(result.clipClassificationFrameCount, 5);
  assert.ok(result.extraVisualDecodeFrameCount <= MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET);
  assert.ok(result.signaturePayloadBytesEstimate <= MAX_SCENE_CHANGE_SIGNATURE_MEMORY_BYTES);
  assert.equal(result.timestampBasis.includes("not frame PTS"), true);
  assert.equal(result.candidates.some((item) => item.boundaryType === "verified"), false);
});

test("a 3-second six-scene sequence retains multiple independent cut candidates", async () => {
  const signatures = colors.map(solid);
  const cutTimes = [500, 1_000, 1_500, 2_000, 2_500];
  const { result } = await detect({
    durationMs: 3_000,
    signatureAt: (timeMs) => signatures[Math.min(5, Math.floor(timeMs / 500))],
  });
  const coveredCuts = cutTimes.filter((cut) => result.candidates.some((candidate) =>
    candidate.classification === "abrupt-visual-change"
    && candidate.candidateRange.startMs <= cut
    && candidate.candidateRange.endMs >= cut));
  assert.ok(coveredCuts.length >= 4, `covered ${coveredCuts.length}/5: ${JSON.stringify(result.candidates)}`);
  assert.ok(result.candidates.length <= MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET);
  assert.ok(result.extraVisualDecodeFrameCount <= MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET);
  assert.ok(result.uncoveredIntervals.length > 0 || coveredCuts.length === 5);
  if (result.extraVisualDecodeFrameCount === MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET) {
    assert.equal(result.samplingBudgetReached, true);
    assert.ok(result.uncoveredIntervals.length > 0 || coveredCuts.length === 5);
    assert.ok(result.candidates.every((candidate) => candidate.samplingBudgetReached));
  }
});

test("first adaptive batch spreads refinements across time regions", async () => {
  const cutTimes = [2_000, 4_500, 7_000, 9_500];
  const signatures = colors.map(solid);
  const { batches, result } = await detect({
    durationMs: 12_000,
    signatureAt: (timeMs) => {
      const scene = cutTimes.filter((cut) => timeMs >= cut).length;
      return signatures[scene];
    },
  });
  assert.ok(batches.length >= 2, JSON.stringify(batches));
  const adaptive = batches[1];
  const regions = new Set(adaptive.map((timeMs) => Math.min(3, Math.floor(timeMs / 12_000 * 4))));
  assert.ok(regions.size >= 3, JSON.stringify({ adaptive, regions: [...regions] }));
  assert.ok(result.extraVisualDecodeFrameCount <= MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET);
});

test("continuous brightness change is kept as gradual evidence rather than a hard-cut inference", async () => {
  const { result } = await detect({
    durationMs: 4_000,
    signatureAt: (timeMs) => {
      const value = Math.round(30 + 185 * Math.min(1, timeMs / 4_000));
      return solid([value, value, value]);
    },
  });
  assert.equal(result.candidates.some((item) => item.boundaryType === "inferred"), false);
  assert.equal(result.candidates.every((item) => item.classification === "possible-gradual-or-continuous"), true);
});

test("locally prominent multi-feature cuts below the old global threshold can be inferred", async () => {
  const layout = (orientation: "horizontal" | "vertical") => imageSignature((x, y) => {
    const firstColor = orientation === "horizontal" ? y < 32 : x < 32;
    return firstColor ? [20, 20, 20] : [190, 190, 190];
  });
  const horizontal = layout("horizontal");
  const vertical = layout("vertical");
  const { result } = await detect({
    durationMs: 10_000,
    signatureAt: (timeMs) => timeMs < 4_125 ? horizontal : vertical,
  });
  const candidate = result.candidates.find((item) => item.candidateRange.startMs <= 4_125
    && item.candidateRange.endMs >= 4_125);
  assert.ok(candidate, JSON.stringify(result.candidates));
  assert.ok(candidate.visualMetrics.combinedDistance >= 0.14);
  assert.ok(candidate.visualMetrics.combinedDistance < 0.22);
  assert.equal(candidate.boundaryType, "inferred");
});

test("an isolated uniform brightness shift remains candidate-only", async () => {
  const dark = solid([60, 60, 60]);
  const bright = solid([100, 100, 100]);
  const { result } = await detect({
    durationMs: 4_000,
    signatureAt: (timeMs) => timeMs < 2_000 ? dark : bright,
  });
  assert.equal(result.candidates.some((item) => item.boundaryType === "inferred"), false);
  assert.equal(result.candidates.some((item) => item.reason.includes("uniform brightness shift")), true);
});

test("continuous subject motion does not by itself become an inferred hard cut", async () => {
  const signatureAt = (timeMs: number) => imageSignature((x, y) => {
    const left = Math.floor((timeMs / 4_000) * 38);
    const inside = x >= left && x < left + 14 && y >= 25 && y < 39;
    return inside ? [220, 210, 40] : [24, 28, 34];
  });
  const { result } = await detect({ durationMs: 4_000, signatureAt });
  assert.equal(result.candidates.some((item) => item.boundaryType === "inferred"), false);
});

test("low-contrast full-black transitions stay explicit candidates and are not called verified cuts", async () => {
  const black = solid([0, 0, 0]);
  const dark = solid([20, 20, 20]);
  const { result } = await detect({
    durationMs: 3_000,
    signatureAt: (timeMs) => timeMs < 1_000 ? black : dark,
  });
  const candidate = result.candidates.find((item) =>
    item.classification === "black-level-transition-candidate"
    && item.candidateRange.startMs <= 1_000
    && item.candidateRange.endMs >= 1_000);
  assert.ok(candidate);
  assert.equal(candidate.boundaryType, "candidate");
});

test("an isolated dark-level change becomes candidate-only and keeps neighboring low-light coverage unresolved", async () => {
  const before = solid([20, 20, 20]);
  const after = solid([38, 38, 38]);
  const cutMs = 1_500;
  const { result } = await detect({
    durationMs: 3_000,
    signatureAt: (timeMs) => timeMs < cutMs ? before : after,
  });
  const candidate = result.candidates.find((item) =>
    item.candidateRange.startMs <= cutMs && item.candidateRange.endMs >= cutMs);
  assert.ok(candidate, JSON.stringify(result));
  assert.equal(candidate.boundaryType, "candidate");
  assert.equal(candidate.classification, "black-level-transition-candidate");
  assert.equal(result.status, "coverage-incomplete");
  assert.ok(result.uncoveredIntervals.some((item) => item.reason.includes("Low-light")));
  assert.ok(result.uncoveredIntervals.some((item) =>
    item.startMs <= cutMs && item.endMs >= cutMs));
  assert.ok(candidate.timeUncertaintyMs > 0);
});

test("uniform low-light footage without a signal is coverage-incomplete rather than confirmed continuous", async () => {
  const dark = solid([20, 20, 20]);
  const { result } = await detect({ durationMs: 3_000, signatureAt: () => dark });
  assert.equal(result.status, "coverage-incomplete");
  assert.equal(result.candidates.length, 0);
  assert.equal(result.uncoveredIntervals.length, 1);
  assert.equal(result.uncoveredIntervals[0].startMs, 0);
  assert.equal(result.uncoveredIntervals[0].endMs, 3_000);
  assert.match(result.uncoveredIntervals[0].reason, /does not establish continuity/);
});

test("low-light motion and gradual brightness changes never become inferred hard cuts", async () => {
  const motion = await detect({
    durationMs: 4_000,
    signatureAt: (timeMs) => imageSignature((x, y) => {
      const left = Math.floor((timeMs / 4_000) * 38);
      const inside = x >= left && x < left + 14 && y >= 25 && y < 39;
      return inside ? [55, 50, 35] : [16, 18, 21];
    }),
  });
  const ramp = await detect({
    durationMs: 4_000,
    signatureAt: (timeMs) => {
      const value = Math.round(12 + 28 * timeMs / 4_000);
      return solid([value, value, value]);
    },
  });
  for (const { result } of [motion, ramp]) {
    assert.equal(result.candidates.some((item) => item.boundaryType === "inferred"), false);
    assert.equal(result.status, "coverage-incomplete");
    assert.ok(result.uncoveredIntervals.length > 0);
  }
});

test("a missed decode is reported as incomplete coverage rather than an invented boundary", async () => {
  const red = solid(colors[0]);
  const blue = solid(colors[2]);
  const coarseTimes = createCoarseFrameSampleTimes(10_000, true);
  const uniformTarget = Math.round(10_000 / 11);
  const result = await detectVideoSceneChanges({
    assetId,
    assetDurationMs: 10_000,
    seedSamples: coarseTimes.map((timeMs) => sampleAt(timeMs, timeMs < 4_125 ? red : blue)),
    captureFrames: async (times) => times
      .filter((time) => time !== uniformTarget)
      .map((requestedTimeMs) => Object.freeze({
        assetId,
        requestedTimeMs,
        sourceTimeMs: requestedTimeMs,
        visualSignature: requestedTimeMs < 4_125 ? red : blue,
      })),
  });
  assert.equal(result.status, "coverage-incomplete");
  assert.ok(result.failureReasons.some((reason) => reason.includes(`${uniformTarget}ms`)));
  assert.ok(result.uncoveredIntervals.some((item) =>
    item.startMs <= uniformTarget && item.endMs >= uniformTarget));
  assert.equal(result.candidates.some((item) => item.boundaryType === "verified"), false);
});
