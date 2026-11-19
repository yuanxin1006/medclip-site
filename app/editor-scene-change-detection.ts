import {
  MAX_COARSE_VIDEO_FRAME_COUNT,
  MAX_FRAME_CAPTURE_REQUEST,
  createCoarseFrameSampleTimes,
  type FrameSample,
  type VisualFrameSample,
  type VisualFrameSignature,
} from "./editor-video-sampling.ts";

export const SCENE_CHANGE_DETECTION_VERSION = "low-resolution-visual-change-v3";
export const MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET = 18;
export const MAX_TOTAL_VISUAL_SIGNATURE_FRAMES_PER_ASSET =
  MAX_COARSE_VIDEO_FRAME_COUNT + MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET;
export const MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET = 8;
export const MAX_SCENE_CHANGE_DETECTION_MS = 6_000;
export const MAX_SCENE_CHANGE_SIGNATURE_MEMORY_BYTES = 64 * 1_024;

const BASE_VISUAL_SCAN_COUNT = 10;
const MAX_ADAPTIVE_SAMPLE_COUNT = MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET - BASE_VISUAL_SCAN_COUNT;
const MAX_ADAPTIVE_BATCH_COUNT = 4;
const MIN_REFINEMENT_INTERVAL_MS = 80;
const MIN_VISUAL_CHANGE_SCORE = 0.22;
const MIN_REFINEMENT_SCORE = 0.14;
const RELATIVE_CUT_SCORE = 0.06;
const MIN_RELATIVE_PROMINENCE = 0.045;
const RELATIVE_NEIGHBOR_MAX_SCORE = 0.025;
const LOW_LIGHT_MEAN_LUMINANCE_MAX = 0.16;
const LOW_LIGHT_CHANGE_SIGNAL_FLOOR = 0.035;
const LOW_LIGHT_PEAK_PROMINENCE = 0.025;
const LOW_LIGHT_STABLE_NEIGHBOR_MAX = 0.025;
const STRONG_VISUAL_CHANGE_SCORE = 0.22;
const HARD_CUT_SCORE = 0.22;
const STABLE_NEIGHBOR_SCORE = 0.16;
const GRADUAL_EDGE_SCORE = 0.045;
const MIN_GRADUAL_INTERVAL_MS = 500;

export type VisualChangeMetrics = Readonly<{
  rgbHistogramDistance: number;
  spatialColorDistance: number;
  spatialColorStructureDistance: number;
  spatialLuminanceDistance: number;
  meanLuminanceDistance: number;
  combinedDistance: number;
}>;

export type ClipAuxiliaryFrameEvidence = Readonly<{
  requestedTimeMs: number;
  topLabel: string;
  topScore: number;
  runnerUpLabel?: string;
  runnerUpScore?: number;
}>;

export type ClipAuxiliaryBoundaryEvidence = Readonly<{
  before?: ClipAuxiliaryFrameEvidence;
  after?: ClipAuxiliaryFrameEvidence;
  topLabelChanged?: boolean;
  scoreInterpretation: "relative-to-label-set; not calibrated accuracy";
}>;

export type SceneChangeCandidate = Readonly<{
  assetId: string;
  beforeSample: Readonly<{ requestedTimeMs: number; sourceTimeMs: number }>;
  afterSample: Readonly<{ requestedTimeMs: number; sourceTimeMs: number }>;
  candidateRange: Readonly<{ startMs: number; endMs: number }>;
  estimateMs: number;
  visualMetrics: VisualChangeMetrics;
  clipAuxiliary?: ClipAuxiliaryBoundaryEvidence;
  boundaryType: "candidate" | "inferred" | "verified";
  classification: "abrupt-visual-change" | "possible-gradual-or-continuous" | "black-level-transition-candidate";
  timeUncertaintyMs: number;
  samplingBudgetReached: boolean;
  reason: string;
}>;

export type SceneChangeUncoveredInterval = Readonly<{
  startMs: number;
  endMs: number;
  reason: string;
}>;

export type SceneChangeDetectionResult = Readonly<{
  version: typeof SCENE_CHANGE_DETECTION_VERSION;
  assetId: string;
  status: "candidates-found" | "candidate-only" | "gradual-or-continuous-only" | "no-change-evidence" | "coverage-incomplete";
  timestampBasis: "requested-seek-brackets; sourceTimeMs is rounded video.currentTime, not frame PTS";
  candidates: readonly SceneChangeCandidate[];
  uncoveredIntervals: readonly SceneChangeUncoveredInterval[];
  sampledTimesMs: readonly number[];
  reusedSeedFrameCount: number;
  extraVisualDecodeFrameCount: number;
  totalVisualSignatureFrameCount: number;
  clipClassificationFrameCount: number;
  samplingBudgetReached: boolean;
  elapsedMs: number;
  signaturePayloadBytesEstimate: number;
  signatureMemoryBudgetBytes: typeof MAX_SCENE_CHANGE_SIGNATURE_MEMORY_BYTES;
  failureReasons: readonly string[];
}>;

export type SceneChangeDetectionInput = Readonly<{
  assetId: string;
  assetDurationMs: number;
  /** Reuse up to five already-decoded semantic frames; CLIP labels never drive the visual decision. */
  seedSamples?: readonly FrameSample[];
  clipEvidence?: readonly ClipAuxiliaryFrameEvidence[];
  captureFrames: (
    requestedTimesMs: readonly number[],
    signal: AbortSignal,
  ) => Promise<readonly VisualFrameSample[]>;
}>;

type OrderedFrame = Readonly<{
  requestedTimeMs: number;
  sourceTimeMs: number;
  visualSignature: VisualFrameSignature;
}>;

type ScoredEdge = Readonly<{
  before: OrderedFrame;
  after: OrderedFrame;
  metrics: VisualChangeMetrics;
}>;

function invalid(message: string): never {
  throw new TypeError(message);
}

function clampScore(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 1_000_000) / 1_000_000;
}

function validSignature(value: unknown): value is VisualFrameSignature {
  if (typeof value !== "object" || value === null) return false;
  const signature = value as Partial<VisualFrameSignature>;
  return Array.isArray(signature.rgbHistogram)
    && signature.rgbHistogram.length === 48
    && signature.rgbHistogram.every((item) => Number.isFinite(item) && item >= 0 && item <= 1)
    && Array.isArray(signature.rgbSpatialGrid)
    && signature.rgbSpatialGrid.length === 192
    && signature.rgbSpatialGrid.every((item) => Number.isFinite(item) && item >= 0 && item <= 1)
    && Array.isArray(signature.luminanceGrid)
    && signature.luminanceGrid.length === 64
    && signature.luminanceGrid.every((item) => Number.isFinite(item) && item >= 0 && item <= 1)
    && Number.isFinite(signature.meanLuminance)
    && signature.meanLuminance! >= 0
    && signature.meanLuminance! <= 1
    && typeof signature.isBlack === "boolean";
}

function validateDuration(durationMs: number): number {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    invalid("Scene-change detection requires a positive safe integer duration in milliseconds.");
  }
  return durationMs;
}

export function compareVisualFrameSignatures(
  left: VisualFrameSignature,
  right: VisualFrameSignature,
): VisualChangeMetrics {
  if (!validSignature(left) || !validSignature(right)) {
    invalid("Scene-change comparison requires valid compact visual signatures.");
  }
  let channelHistogramDistance = 0;
  for (let channel = 0; channel < 3; channel += 1) {
    let channelDistance = 0;
    let cumulativeDifference = 0;
    for (let bin = 0; bin < 16; bin += 1) {
      cumulativeDifference += left.rgbHistogram[channel * 16 + bin]
        - right.rgbHistogram[channel * 16 + bin];
      channelDistance += Math.abs(cumulativeDifference);
    }
    // One adjacent-bin brightness shift is small; distant color distributions remain large.
    channelHistogramDistance += channelDistance / 15;
  }
  const rgbHistogramDistance = clampScore(channelHistogramDistance / 3);
  let spatialColorDistance = 0;
  const meanChannelDelta = [0, 0, 0];
  for (let cell = 0; cell < 64; cell += 1) {
    for (let channel = 0; channel < 3; channel += 1) {
      const offset = cell * 3 + channel;
      const delta = right.rgbSpatialGrid[offset] - left.rgbSpatialGrid[offset];
      spatialColorDistance += Math.abs(delta);
      meanChannelDelta[channel] += delta / 64;
    }
  }
  spatialColorDistance = clampScore(spatialColorDistance / 192);
  let spatialColorStructureDistance = 0;
  for (let cell = 0; cell < 64; cell += 1) {
    for (let channel = 0; channel < 3; channel += 1) {
      const offset = cell * 3 + channel;
      const delta = right.rgbSpatialGrid[offset] - left.rgbSpatialGrid[offset];
      spatialColorStructureDistance += Math.abs(delta - meanChannelDelta[channel]);
    }
  }
  spatialColorStructureDistance = clampScore(spatialColorStructureDistance / 192);
  let spatialLuminanceDistance = 0;
  for (let index = 0; index < 64; index += 1) {
    spatialLuminanceDistance += Math.abs(left.luminanceGrid[index] - right.luminanceGrid[index]);
  }
  spatialLuminanceDistance = clampScore(spatialLuminanceDistance / 64);
  const meanLuminanceDistance = clampScore(Math.abs(left.meanLuminance - right.meanLuminance));
  const combinedDistance = clampScore(
    rgbHistogramDistance * 0.35
    + spatialColorDistance * 0.25
    + spatialColorStructureDistance * 0.2
    + spatialLuminanceDistance * 0.1
    + meanLuminanceDistance * 0.1,
  );
  return Object.freeze({
    rgbHistogramDistance,
    spatialColorDistance,
    spatialColorStructureDistance,
    spatialLuminanceDistance,
    meanLuminanceDistance,
    combinedDistance,
  });
}

function uniformScanTimes(durationMs: number): readonly number[] {
  const lastSafeTimeMs = Math.max(0, durationMs - 1);
  return Object.freeze([...new Set(Array.from({ length: BASE_VISUAL_SCAN_COUNT }, (_, index) => {
    const requestedTimeMs = Math.round(durationMs * (index + 1) / (BASE_VISUAL_SCAN_COUNT + 1));
    return Math.max(0, Math.min(lastSafeTimeMs, requestedTimeMs));
  }))]);
}

function asOrderedFrame(sample: {
  assetId: string;
  sourceTimeMs: number;
  requestedTimeMs?: number;
  visualSignature?: VisualFrameSignature;
}, assetId: string, durationMs: number): OrderedFrame | undefined {
  const requestedTimeMs = sample.requestedTimeMs ?? sample.sourceTimeMs;
  if (
    sample.assetId !== assetId
    || !Number.isSafeInteger(sample.sourceTimeMs)
    || sample.sourceTimeMs < 0
    || sample.sourceTimeMs >= durationMs
    || !Number.isSafeInteger(requestedTimeMs)
    || requestedTimeMs < 0
    || requestedTimeMs >= durationMs
    || !validSignature(sample.visualSignature)
  ) return undefined;
  return Object.freeze({
    requestedTimeMs,
    sourceTimeMs: sample.sourceTimeMs,
    visualSignature: sample.visualSignature,
  });
}

function scoreEdges(frames: readonly OrderedFrame[]): readonly ScoredEdge[] {
  return Object.freeze(frames.slice(1).map((after, index) => {
    const before = frames[index];
    return Object.freeze({
      before,
      after,
      metrics: compareVisualFrameSignatures(before.visualSignature, after.visualSignature),
    });
  }));
}

function intervalPriority(
  edge: ScoredEdge,
  previousEdge: ScoredEdge | undefined,
  nextEdge: ScoredEdge | undefined,
): number {
  const width = edge.after.requestedTimeMs - edge.before.requestedTimeMs;
  const adjacent = Math.max(previousEdge?.metrics.combinedDistance ?? 0, nextEdge?.metrics.combinedDistance ?? 0);
  return edge.metrics.combinedDistance * Math.min(2, width / 250)
    + Math.max(0, edge.metrics.combinedDistance - adjacent) * 0.35;
}

function chooseAdaptiveTimes(
  frames: readonly OrderedFrame[],
  remainingBudget: number,
  durationMs: number,
): readonly number[] {
  if (remainingBudget <= 0) return Object.freeze([]);
  const edges = scoreEdges(frames);
  const eligible = edges.flatMap((edge, index) => {
    const previousEdge = edges[index - 1];
    const nextEdge = edges[index + 1];
    const relativePeak = isRelativePeak(edge, previousEdge, nextEdge);
    const lowLightPeak = isLowLightRelativePeak(edge, previousEdge, nextEdge);
    if (
      (edge.metrics.combinedDistance < MIN_REFINEMENT_SCORE && !relativePeak && !lowLightPeak)
      || edge.after.requestedTimeMs - edge.before.requestedTimeMs <= MIN_REFINEMENT_INTERVAL_MS
      || (isLikelyGlobalBrightnessShift(edge) && !lowLightPeak)
    ) return [];
    return [{ edge, index, priority: intervalPriority(edge, previousEdge, nextEdge) }];
  }).sort((left, right) => right.priority - left.priority
    || left.edge.before.requestedTimeMs - right.edge.before.requestedTimeMs);
  const batchLimit = Math.min(MAX_ADAPTIVE_BATCH_COUNT, remainingBudget);
  const selected: ScoredEdge[] = [];
  const overlaps = (edge: ScoredEdge) => selected.some((item) =>
    edge.before.requestedTimeMs < item.after.requestedTimeMs
    && item.before.requestedTimeMs < edge.after.requestedTimeMs);
  // First pass spreads refinements over the duration; later slots may revisit regions.
  const winners = new Map<number, ScoredEdge>();
  for (const item of eligible) {
    const midpoint = (item.edge.before.requestedTimeMs + item.edge.after.requestedTimeMs) / 2;
    const region = Math.min(MAX_ADAPTIVE_BATCH_COUNT - 1,
      Math.floor(midpoint / durationMs * MAX_ADAPTIVE_BATCH_COUNT));
    if (!winners.has(region)) winners.set(region, item.edge);
  }
  const diverse = [...winners.values()].sort((left, right) => {
    const li = edges.indexOf(left);
    const ri = edges.indexOf(right);
    return intervalPriority(right, edges[ri - 1], edges[ri + 1])
      - intervalPriority(left, edges[li - 1], edges[li + 1]);
  });
  for (const edge of diverse) {
    if (selected.length >= batchLimit) break;
    if (!overlaps(edge)) selected.push(edge);
  }
  for (const item of eligible) {
    if (selected.length >= batchLimit) break;
    if (!overlaps(item.edge)) selected.push(item.edge);
  }
  return Object.freeze(selected.map((edge) =>
    Math.floor((edge.before.requestedTimeMs + edge.after.requestedTimeMs) / 2))
    .filter((time) => !frames.some((frame) => frame.requestedTimeMs === time)));
}


function nearestClipEvidence(
  evidence: readonly ClipAuxiliaryFrameEvidence[],
  requestedTimeMs: number,
): ClipAuxiliaryFrameEvidence | undefined {
  return evidence
    .slice()
    .sort((left, right) => Math.abs(left.requestedTimeMs - requestedTimeMs)
      - Math.abs(right.requestedTimeMs - requestedTimeMs)
      || left.requestedTimeMs - right.requestedTimeMs)[0];
}

function clipAuxiliaryFor(
  evidence: readonly ClipAuxiliaryFrameEvidence[],
  beforeMs: number,
  afterMs: number,
): ClipAuxiliaryBoundaryEvidence | undefined {
  if (evidence.length === 0) return undefined;
  const before = nearestClipEvidence(evidence, beforeMs);
  const after = nearestClipEvidence(evidence, afterMs);
  return Object.freeze({
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
    ...(before && after ? { topLabelChanged: before.topLabel !== after.topLabel } : {}),
    scoreInterpretation: "relative-to-label-set; not calibrated accuracy",
  });
}

function isStableNeighbor(edge: ScoredEdge | undefined, limit = STABLE_NEIGHBOR_SCORE): boolean {
  return !edge || edge.metrics.combinedDistance <= limit;
}

function hasLowLightChangeSignal(edge: ScoredEdge): boolean {
  const metrics = edge.metrics;
  return Math.min(edge.before.visualSignature.meanLuminance, edge.after.visualSignature.meanLuminance)
      <= LOW_LIGHT_MEAN_LUMINANCE_MAX
    && Math.max(
      metrics.combinedDistance,
      metrics.rgbHistogramDistance,
      metrics.spatialColorDistance,
      metrics.spatialLuminanceDistance,
    ) >= LOW_LIGHT_CHANGE_SIGNAL_FLOOR;
}

function isLowLightRelativePeak(
  edge: ScoredEdge,
  previousEdge: ScoredEdge | undefined,
  nextEdge: ScoredEdge | undefined,
): boolean {
  if (!previousEdge || !nextEdge || !hasLowLightChangeSignal(edge)) return false;
  const adjacent = Math.max(previousEdge.metrics.combinedDistance, nextEdge.metrics.combinedDistance);
  return edge.metrics.combinedDistance - adjacent >= LOW_LIGHT_PEAK_PROMINENCE
    && isStableNeighbor(previousEdge, LOW_LIGHT_STABLE_NEIGHBOR_MAX)
    && isStableNeighbor(nextEdge, LOW_LIGHT_STABLE_NEIGHBOR_MAX);
}

function isBlackOrDarkTransition(
  edge: ScoredEdge,
  previousEdge: ScoredEdge | undefined,
  nextEdge: ScoredEdge | undefined,
): boolean {
  const before = edge.before.visualSignature;
  const after = edge.after.visualSignature;
  const nearBlackOrDark = Math.min(before.meanLuminance, after.meanLuminance) <= LOW_LIGHT_MEAN_LUMINANCE_MAX;
  return before.isBlack !== after.isBlack
    || (nearBlackOrDark && (hasLowLightChangeSignal(edge)
      || edge.metrics.combinedDistance >= STRONG_VISUAL_CHANGE_SCORE
      || isRelativePeak(edge, previousEdge, nextEdge)));
}

function isLikelyGlobalBrightnessShift(edge: ScoredEdge): boolean {
  const channelMeans = [0, 0, 0];
  for (let cell = 0; cell < 64; cell += 1) {
    for (let channel = 0; channel < 3; channel += 1) {
      const offset = cell * 3 + channel;
      channelMeans[channel] += (edge.after.visualSignature.rgbSpatialGrid[offset]
        - edge.before.visualSignature.rgbSpatialGrid[offset]) / 64;
    }
  }
  const sameDirection = channelMeans.every((value) => value > 0.015)
    || channelMeans.every((value) => value < -0.015);
  const channelSpread = Math.max(...channelMeans) - Math.min(...channelMeans);
  return sameDirection
    && channelSpread <= 0.12
    && edge.metrics.meanLuminanceDistance >= 0.05
    && edge.metrics.spatialColorStructureDistance <= 0.035;
}

function isRelativePeak(edge: ScoredEdge, previousEdge: ScoredEdge | undefined, nextEdge: ScoredEdge | undefined): boolean {
  if (!previousEdge || !nextEdge || edge.metrics.combinedDistance < RELATIVE_CUT_SCORE) return false;
  const adjacent = Math.max(previousEdge.metrics.combinedDistance, nextEdge.metrics.combinedDistance);
  return edge.metrics.combinedDistance - adjacent >= MIN_RELATIVE_PROMINENCE
    && isStableNeighbor(previousEdge, RELATIVE_NEIGHBOR_MAX_SCORE)
    && isStableNeighbor(nextEdge, RELATIVE_NEIGHBOR_MAX_SCORE);
}

function hasIndependentFeatureSupport(edge: ScoredEdge): boolean {
  const metrics = edge.metrics;
  return (metrics.rgbHistogramDistance >= 0.08
      && (metrics.spatialColorStructureDistance >= 0.045 || metrics.spatialLuminanceDistance >= 0.08))
    || (metrics.spatialColorStructureDistance >= 0.10 && metrics.spatialLuminanceDistance >= 0.10);
}

function isPotentialCut(edge: ScoredEdge, previousEdge: ScoredEdge | undefined, nextEdge: ScoredEdge | undefined): boolean {
  const stableSides = isStableNeighbor(previousEdge) && isStableNeighbor(nextEdge);
  return (edge.metrics.combinedDistance >= STRONG_VISUAL_CHANGE_SCORE && stableSides)
    || edge.before.visualSignature.isBlack !== edge.after.visualSignature.isBlack
    || isRelativePeak(edge, previousEdge, nextEdge)
    || isLowLightRelativePeak(edge, previousEdge, nextEdge);
}


function makeCandidate(
  assetId: string,
  edge: ScoredEdge,
  previousEdge: ScoredEdge | undefined,
  nextEdge: ScoredEdge | undefined,
  clipEvidence: readonly ClipAuxiliaryFrameEvidence[],
  samplingBudgetReached: boolean,
): SceneChangeCandidate {
  const widthMs = edge.after.requestedTimeMs - edge.before.requestedTimeMs;
  const blackLevelChange = isBlackOrDarkTransition(edge, previousEdge, nextEdge);
  const relativePeak = isRelativePeak(edge, previousEdge, nextEdge);
  const isolatedSharpChange = !blackLevelChange
    && !isLikelyGlobalBrightnessShift(edge)
    && (edge.metrics.combinedDistance >= HARD_CUT_SCORE
      || (relativePeak && hasIndependentFeatureSupport(edge)))
    && widthMs <= 180
    && isStableNeighbor(previousEdge)
    && isStableNeighbor(nextEdge);
  return Object.freeze({
    assetId,
    beforeSample: Object.freeze({
      requestedTimeMs: edge.before.requestedTimeMs,
      sourceTimeMs: edge.before.sourceTimeMs,
    }),
    afterSample: Object.freeze({
      requestedTimeMs: edge.after.requestedTimeMs,
      sourceTimeMs: edge.after.sourceTimeMs,
    }),
    candidateRange: Object.freeze({
      startMs: edge.before.requestedTimeMs,
      endMs: edge.after.requestedTimeMs,
    }),
    estimateMs: Math.round((edge.before.requestedTimeMs + edge.after.requestedTimeMs) / 2),
    visualMetrics: edge.metrics,
    ...(clipAuxiliaryFor(clipEvidence, edge.before.requestedTimeMs, edge.after.requestedTimeMs)
      ? { clipAuxiliary: clipAuxiliaryFor(clipEvidence, edge.before.requestedTimeMs, edge.after.requestedTimeMs) }
      : {}),
    boundaryType: isolatedSharpChange ? "inferred" : "candidate",
    classification: blackLevelChange
      ? "black-level-transition-candidate"
      : "abrupt-visual-change",
    timeUncertaintyMs: widthMs,
    samplingBudgetReached,
    reason: blackLevelChange
      ? "Black or near-black level change remains candidate-only; low-light evidence cannot establish a hard cut."
      : isLikelyGlobalBrightnessShift(edge)
      ? "A spatially uniform brightness shift remains candidate-only; exposure or lighting change cannot be distinguished from a cut."
      : isolatedSharpChange
      ? "A strong or locally prominent multi-feature discontinuity has stable sampled neighbors and a narrow requested-time bracket; this is still an inference, not a decoded-frame PTS."
      : "Visual difference is a boundary candidate; evidence does not isolate a hard cut.",
  });
}

function buildCandidates(
  assetId: string,
  frames: readonly OrderedFrame[],
  clipEvidence: readonly ClipAuxiliaryFrameEvidence[],
  samplingBudgetReached: boolean,
): readonly SceneChangeCandidate[] {
  const edges = scoreEdges(frames);
  const sharpEdges = edges.flatMap((edge, index) => {
    const previousEdge = edges[index - 1];
    const nextEdge = edges[index + 1];
    return isPotentialCut(edge, previousEdge, nextEdge)
      ? [{ edge, index, priority: intervalPriority(edge, previousEdge, nextEdge) }]
      : [];
  });
  const candidates = sharpEdges
    .sort((left, right) => right.priority - left.priority
      || left.edge.before.requestedTimeMs - right.edge.before.requestedTimeMs)
    .slice(0, MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET)
    .sort((left, right) => left.edge.before.requestedTimeMs - right.edge.before.requestedTimeMs)
    .map(({ edge, index }) => makeCandidate(
      assetId,
      edge,
      edges[index - 1],
      edges[index + 1],
      clipEvidence,
      samplingBudgetReached,
    ));

  const sharpEdgeIndices = new Set(sharpEdges.map((item) => item.index));
  const gradualEdges = edges.flatMap((edge, index) =>
    edge.metrics.combinedDistance >= GRADUAL_EDGE_SCORE && !sharpEdgeIndices.has(index)
      ? [{ edge, index }]
      : []);
  const gradualGroups: Array<Array<{ edge: ScoredEdge; index: number }>> = [];
  for (const item of gradualEdges) {
    const previous = gradualGroups.at(-1);
    const previousItem = previous?.at(-1);
    if (previous && previousItem && item.index === previousItem.index + 1) previous.push(item);
    else gradualGroups.push([item]);
  }
  const gradualCandidates = gradualGroups
    .filter((group) => group.length >= 3
      && group.at(-1)!.edge.after.requestedTimeMs - group[0].edge.before.requestedTimeMs >= MIN_GRADUAL_INTERVAL_MS)
    .map((group) => {
      const first = group[0].edge;
      const last = group.at(-1)!.edge;
      const peak = group.reduce((best, item) => item.edge.metrics.combinedDistance > best.edge.metrics.combinedDistance
        ? item
        : best, group[0]);
      const beforeMs = first.before.requestedTimeMs;
      const afterMs = last.after.requestedTimeMs;
      return Object.freeze({
        assetId,
        beforeSample: Object.freeze({ requestedTimeMs: beforeMs, sourceTimeMs: first.before.sourceTimeMs }),
        afterSample: Object.freeze({ requestedTimeMs: afterMs, sourceTimeMs: last.after.sourceTimeMs }),
        candidateRange: Object.freeze({ startMs: beforeMs, endMs: afterMs }),
        estimateMs: Math.round((beforeMs + afterMs) / 2),
        visualMetrics: peak.edge.metrics,
        ...(clipAuxiliaryFor(clipEvidence, beforeMs, afterMs)
          ? { clipAuxiliary: clipAuxiliaryFor(clipEvidence, beforeMs, afterMs) }
          : {}),
        boundaryType: "candidate" as const,
        classification: "possible-gradual-or-continuous" as const,
        timeUncertaintyMs: afterMs - beforeMs,
        samplingBudgetReached,
        reason: "Visual evidence changes over several adjacent samples; gradual transition or continuous motion cannot be treated as a hard cut.",
      });
    });
  return Object.freeze([...candidates, ...gradualCandidates]
    .sort((left, right) => left.candidateRange.startMs - right.candidateRange.startMs)
    .slice(0, MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET));
}

function validateClipEvidence(evidence: readonly ClipAuxiliaryFrameEvidence[], durationMs: number): void {
  if (evidence.length > MAX_TOTAL_VISUAL_SIGNATURE_FRAMES_PER_ASSET) {
    invalid("CLIP auxiliary evidence exceeds the per-asset frame limit.");
  }
  for (const item of evidence) {
    if (
      !Number.isSafeInteger(item.requestedTimeMs)
      || item.requestedTimeMs < 0
      || item.requestedTimeMs >= durationMs
      || !item.topLabel
      || item.topLabel.length > 120
      || !Number.isFinite(item.topScore)
      || item.topScore < 0
      || item.topScore > 1
      || (item.runnerUpScore !== undefined && (!Number.isFinite(item.runnerUpScore)
        || item.runnerUpScore < 0 || item.runnerUpScore > 1))
      || (item.runnerUpLabel !== undefined && (!item.runnerUpLabel || item.runnerUpLabel.length > 120))
    ) invalid("CLIP auxiliary evidence is malformed.");
  }
}

function mergeUncoveredIntervals(
  intervals: readonly SceneChangeUncoveredInterval[],
): SceneChangeUncoveredInterval[] {
  const ordered = intervals
    .filter((item) => item.endMs > item.startMs)
    .slice()
    .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
  const merged: SceneChangeUncoveredInterval[] = [];
  for (const item of ordered) {
    const previous = merged.at(-1);
    if (previous && item.startMs <= previous.endMs) {
      merged[merged.length - 1] = Object.freeze({
        startMs: previous.startMs,
        endMs: Math.max(previous.endMs, item.endMs),
        reason: previous.reason.includes(item.reason)
          ? previous.reason
          : `${previous.reason} ${item.reason}`.slice(0, 500),
      });
    } else {
      merged.push(Object.freeze({ startMs: item.startMs, endMs: item.endMs, reason: item.reason.slice(0, 500) }));
    }
  }
  if (merged.length <= MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET) return merged;
  const retained = merged.slice(0, MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET - 1);
  const overflow = merged.slice(MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET - 1);
  retained.push(Object.freeze({
    startMs: overflow[0].startMs,
    endMs: overflow.at(-1)!.endMs,
    reason: "Additional unresolved intervals were combined to stay within the per-asset evidence limit.",
  }));
  return retained;
}

function buildUncoveredIntervals(
  frames: readonly OrderedFrame[],
  edges: readonly ScoredEdge[],
  candidates: readonly SceneChangeCandidate[],
  failures: readonly string[],
  samplingBudgetReached: boolean,
  durationMs: number,
): SceneChangeUncoveredInterval[] {
  const intervals: SceneChangeUncoveredInterval[] = [];
  for (const edge of edges) {
    const isLowLight = edge.before.visualSignature.isBlack
      || edge.after.visualSignature.isBlack
      || Math.min(edge.before.visualSignature.meanLuminance, edge.after.visualSignature.meanLuminance)
        <= LOW_LIGHT_MEAN_LUMINANCE_MAX;
    if (!isLowLight) continue;
    const representedByCandidate = candidates.some((candidate) =>
      candidate.beforeSample.requestedTimeMs === edge.before.requestedTimeMs
      && candidate.afterSample.requestedTimeMs === edge.after.requestedTimeMs);
    if (representedByCandidate) continue;
    intervals.push({
      startMs: edge.before.requestedTimeMs,
      endMs: edge.after.requestedTimeMs,
      reason: hasLowLightChangeSignal(edge)
        ? "Low-light visual evidence shows a difference that is not a localized boundary candidate; the interval remains unresolved and cannot be treated as continuity."
        : "Low-light features are unreliable for ruling out a scene change; no detected difference does not establish continuity.",
    });
  }

  const firstFrame = frames[0];
  if (firstFrame && firstFrame.requestedTimeMs > 0
    && (firstFrame.visualSignature.isBlack
      || firstFrame.visualSignature.meanLuminance <= LOW_LIGHT_MEAN_LUMINANCE_MAX)) {
    intervals.push({
      startMs: 0,
      endMs: firstFrame.requestedTimeMs,
      reason: "The asset begins before the first reliable low-light sample; this opening range is unresolved.",
    });
  }
  const lastFrame = frames.at(-1);
  if (lastFrame && lastFrame.requestedTimeMs < durationMs
    && (lastFrame.visualSignature.isBlack
      || lastFrame.visualSignature.meanLuminance <= LOW_LIGHT_MEAN_LUMINANCE_MAX)) {
    intervals.push({
      startMs: lastFrame.requestedTimeMs,
      endMs: durationMs,
      reason: "The asset continues beyond the last reliable low-light sample; this ending range is unresolved.",
    });
  }

  for (const failure of failures) {
    const match = /requested (\d+)ms/i.exec(failure);
    if (!match) continue;
    const requestedTimeMs = Number(match[1]);
    const before = frames.filter((frame) => frame.requestedTimeMs < requestedTimeMs).at(-1);
    const after = frames.find((frame) => frame.requestedTimeMs > requestedTimeMs);
    if (before || after) {
      intervals.push({
        startMs: before?.requestedTimeMs ?? 0,
        endMs: after?.requestedTimeMs ?? durationMs,
        reason: "A requested visual sample failed; this neighboring time range is unresolved and cannot be treated as continuity.",
      });
    }
  }

  const hasUnlocalizedFailure = failures.some((failure) => !/requested \d+ms/i.test(failure));
  if (samplingBudgetReached && intervals.length === 0 && hasUnlocalizedFailure) {
    intervals.push({
      startMs: frames[0]?.requestedTimeMs ?? 0,
      endMs: frames.at(-1)?.requestedTimeMs ?? durationMs,
      reason: "Sampling stopped at a budget or capture limit before coverage could be confirmed; the remaining asset range is unresolved.",
    });
  }
  return mergeUncoveredIntervals(intervals);
}

/**
 * Independent visual change scan. It never uses a CLIP top-label change as a boundary rule.
 * The seed is the existing five-frame semantic coarse sample set; all other decodes are capped.
 */
export async function detectVideoSceneChanges(
  input: SceneChangeDetectionInput,
): Promise<SceneChangeDetectionResult> {
  const durationMs = validateDuration(input.assetDurationMs);
  if (!input.assetId || input.assetId !== input.assetId.trim() || input.assetId.length > 512) {
    invalid("Scene-change detection requires a normalized asset ID.");
  }
  const clipEvidence = input.clipEvidence ?? [];
  validateClipEvidence(clipEvidence, durationMs);
  const startedAt = globalThis.performance?.now?.() ?? Date.now();
  const deadline = startedAt + MAX_SCENE_CHANGE_DETECTION_MS;
  const abortController = new AbortController();
  const timeout = globalThis.setTimeout(() => abortController.abort(), MAX_SCENE_CHANGE_DETECTION_MS);
  const framesByTime = new Map<number, OrderedFrame>();
  const failures: string[] = [];
  let extraVisualDecodeFrameCount = 0;
  let reusedSeedFrameCount = 0;
  let samplingBudgetReached = false;

  try {
    const seedSamples = input.seedSamples ?? [];
    if (seedSamples.length > MAX_COARSE_VIDEO_FRAME_COUNT) {
      invalid("Scene-change detection can reuse no more than five semantic coarse samples.");
    }
    const coarseTimes = createCoarseFrameSampleTimes(durationMs, true);
    const coarseTimeSet = new Set(coarseTimes);
    for (const sample of seedSamples) {
      const frame = asOrderedFrame(sample, input.assetId, durationMs);
      if (!frame || !coarseTimeSet.has(frame.requestedTimeMs)) continue;
      if (!framesByTime.has(frame.requestedTimeMs)) {
        framesByTime.set(frame.requestedTimeMs, frame);
        reusedSeedFrameCount += 1;
      }
    }
    const expectedBaseTimes = [...new Set([
      ...coarseTimes,
      ...uniformScanTimes(durationMs),
    ])].sort((left, right) => left - right);
    const missingBaseTimes = expectedBaseTimes
      .filter((time) => !framesByTime.has(time))
      .slice(0, MAX_TOTAL_VISUAL_SIGNATURE_FRAMES_PER_ASSET - framesByTime.size);

    const capture = async (requestedTimes: readonly number[]): Promise<void> => {
      if (requestedTimes.length === 0) return;
      for (let offset = 0; offset < requestedTimes.length; offset += MAX_FRAME_CAPTURE_REQUEST) {
        const batch = requestedTimes.slice(offset, offset + MAX_FRAME_CAPTURE_REQUEST);
        const remaining = MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET - extraVisualDecodeFrameCount;
        if (batch.length > remaining || framesByTime.size + batch.length > MAX_TOTAL_VISUAL_SIGNATURE_FRAMES_PER_ASSET) {
          samplingBudgetReached = true;
          failures.push("Visual frame budget reached before all requested samples could be decoded.");
          return;
        }
        if (abortController.signal.aborted || (globalThis.performance?.now?.() ?? Date.now()) >= deadline) {
          samplingBudgetReached = true;
          abortController.abort();
          failures.push("Visual sampling time budget was exhausted.");
          return;
        }
        extraVisualDecodeFrameCount += batch.length;
        try {
          const samples = await input.captureFrames(batch, abortController.signal);
          const requested = new Set(batch);
          const returned = new Set<number>();
          for (const sample of samples) {
            const frame = asOrderedFrame(sample, input.assetId, durationMs);
            if (!frame || !requested.has(frame.requestedTimeMs) || returned.has(frame.requestedTimeMs)) continue;
            returned.add(frame.requestedTimeMs);
            framesByTime.set(frame.requestedTimeMs, frame);
          }
          for (const time of batch) {
            if (!returned.has(time)) failures.push(`No valid visual signature was returned for requested ${time}ms.`);
          }
        } catch (error) {
          failures.push(abortController.signal.aborted
            ? "Visual frame capture stopped at its time budget."
            : `Visual frame capture failed: ${error instanceof Error ? error.message.slice(0, 180) : "unknown error"}`);
          if (abortController.signal.aborted) samplingBudgetReached = true;
          return;
        }
      }
    };

    await capture(missingBaseTimes);
    let adaptiveFrames = 0;
    while (
      !abortController.signal.aborted
      && adaptiveFrames < MAX_ADAPTIVE_SAMPLE_COUNT
      && (globalThis.performance?.now?.() ?? Date.now()) < deadline
    ) {
      const remaining = Math.min(
        MAX_ADAPTIVE_SAMPLE_COUNT - adaptiveFrames,
        MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET - extraVisualDecodeFrameCount,
        MAX_TOTAL_VISUAL_SIGNATURE_FRAMES_PER_ASSET - framesByTime.size,
      );
      const times = chooseAdaptiveTimes(
        [...framesByTime.values()].sort((left, right) => left.requestedTimeMs - right.requestedTimeMs),
        remaining,
        durationMs,
      );
      if (times.length === 0) break;
      const beforeCount = framesByTime.size;
      await capture(times);
      adaptiveFrames += times.length;
      if (framesByTime.size === beforeCount) break;
    }
    const unresolvedAfterAdaptive = scoreEdges(
      [...framesByTime.values()].sort((left, right) => left.requestedTimeMs - right.requestedTimeMs),
    ).some((edge, index, currentEdges) => {
      const previousEdge = currentEdges[index - 1];
      const nextEdge = currentEdges[index + 1];
      const relativePeak = isRelativePeak(edge, previousEdge, nextEdge);
      const lowLightPeak = isLowLightRelativePeak(edge, previousEdge, nextEdge);
      return (edge.metrics.combinedDistance >= MIN_REFINEMENT_SCORE || relativePeak || lowLightPeak)
        && edge.after.requestedTimeMs - edge.before.requestedTimeMs > MIN_REFINEMENT_INTERVAL_MS;
    });
    if (
      extraVisualDecodeFrameCount >= MAX_ADDITIONAL_VISUAL_DECODE_FRAMES_PER_ASSET
      || (adaptiveFrames >= MAX_ADAPTIVE_SAMPLE_COUNT && unresolvedAfterAdaptive)
    ) samplingBudgetReached = true;
  } finally {
    globalThis.clearTimeout(timeout);
  }

  const frames = [...framesByTime.values()].sort((left, right) => left.requestedTimeMs - right.requestedTimeMs);
  const edges = scoreEdges(frames);
  const candidates = buildCandidates(input.assetId, frames, clipEvidence, samplingBudgetReached);
  const uncoveredIntervals: SceneChangeUncoveredInterval[] = [];
  for (let index = 0; index < edges.length; index += 1) {
    const edge = edges[index];
    const widthMs = edge.after.requestedTimeMs - edge.before.requestedTimeMs;
    const relativePeak = isRelativePeak(edge, edges[index - 1], edges[index + 1]);
    const lowLightPeak = isLowLightRelativePeak(edge, edges[index - 1], edges[index + 1]);
    if ((edge.metrics.combinedDistance >= MIN_REFINEMENT_SCORE || relativePeak || lowLightPeak)
      && widthMs > MIN_REFINEMENT_INTERVAL_MS) {
      uncoveredIntervals.push(Object.freeze({
        startMs: edge.before.requestedTimeMs,
        endMs: edge.after.requestedTimeMs,
        reason: samplingBudgetReached
          ? "A significant interval remains wider than the local refinement target because the sampling budget was reached."
          : "A significant interval remains wider than the local refinement target; it may contain more than one visual change.",
      }));
    }
  }
  const dedupedFailures = [...new Set(failures)];
  const combinedUncoveredIntervals = buildUncoveredIntervals(
    frames,
    edges,
    candidates,
    dedupedFailures,
    samplingBudgetReached,
    durationMs,
  );
  const boundedUncoveredIntervals = mergeUncoveredIntervals([
    ...combinedUncoveredIntervals,
    ...uncoveredIntervals,
  ]);
  const truncatedCandidates = candidates.slice(0, MAX_SCENE_CHANGE_CANDIDATES_PER_ASSET);
  const signatureBytes = frames.length * (48 + 64 + 192) * Float64Array.BYTES_PER_ELEMENT;
  const elapsedMs = Math.max(0, Math.round((globalThis.performance?.now?.() ?? Date.now()) - startedAt));
  const coverageIncomplete = samplingBudgetReached
    || dedupedFailures.length > 0
    || boundedUncoveredIntervals.length > 0
    || frames.length < Math.min(expectedCoarseCount(durationMs), 3);
  const status: SceneChangeDetectionResult["status"] = coverageIncomplete
    ? "coverage-incomplete"
    : truncatedCandidates.some((candidate) => candidate.classification === "abrupt-visual-change")
      ? "candidates-found"
      : truncatedCandidates.some((candidate) => candidate.classification === "black-level-transition-candidate")
        ? "candidate-only"
      : truncatedCandidates.length > 0
        ? "gradual-or-continuous-only"
        : "no-change-evidence";

  return Object.freeze({
    version: SCENE_CHANGE_DETECTION_VERSION,
    assetId: input.assetId,
    status,
    timestampBasis: "requested-seek-brackets; sourceTimeMs is rounded video.currentTime, not frame PTS",
    candidates: Object.freeze(truncatedCandidates),
    uncoveredIntervals: Object.freeze(boundedUncoveredIntervals),
    sampledTimesMs: Object.freeze(frames.map((frame) => frame.requestedTimeMs)),
    reusedSeedFrameCount,
    extraVisualDecodeFrameCount,
    totalVisualSignatureFrameCount: frames.length,
    clipClassificationFrameCount: new Set(clipEvidence.map((item) => item.requestedTimeMs)).size,
    samplingBudgetReached,
    elapsedMs,
    signaturePayloadBytesEstimate: signatureBytes,
    signatureMemoryBudgetBytes: MAX_SCENE_CHANGE_SIGNATURE_MEMORY_BYTES,
    failureReasons: Object.freeze(dedupedFailures),
  });
}

function expectedCoarseCount(durationMs: number): number {
  return createCoarseFrameSampleTimes(durationMs, true).length;
}
