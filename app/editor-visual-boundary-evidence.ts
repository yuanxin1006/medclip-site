import { SCENE_CHANGE_DETECTION_VERSION, type SceneChangeDetectionResult } from "./editor-scene-change-detection.ts";

export const VISUAL_BOUNDARY_SCHEMA_VERSION = 1 as const;
export const MAX_VISUAL_BOUNDARY_EVIDENCE_BYTES = 24_576;
export const MAX_VISUAL_BOUNDARY_ASSETS = 64;
export const VISUAL_BOUNDARY_SOURCE = "lightweight-visual-difference" as const;

type SourceRange = Readonly<{ startMs: number; endMs: number }>;
type Sample = Readonly<{ requestedTimeMs: number; sourceTimeMs: number }>;
type ClipSummary = Readonly<{
  sourceTimeMs: number;
  predictions: readonly Readonly<{ label: string; score: number }>[];
}>;
type Boundary = Readonly<{
  status: "candidate-only" | "inferred";
  classification: SceneChangeDetectionResult["candidates"][number]["classification"];
  range: SourceRange;
  before: Sample;
  after: Sample;
  uncertaintyMs: number;
  metrics: SceneChangeDetectionResult["candidates"][number]["visualMetrics"];
  reason: string;
}>;
type Coverage = Readonly<{
  status: "sampled" | "coverage-incomplete" | "unavailable" | "stale";
  sampledTimesMs: readonly number[];
  budgetReached: boolean;
  extraDecodeCount: number;
  gaps: readonly Readonly<SourceRange & { reason: string }>[];
  reasons: readonly string[];
}>;
export type VisualBoundaryAssetIdentity = Readonly<{
  assetId: string;
  durationMs: number;
  revision: string | null;
}>;
export type VisualBoundaryEvidence = Readonly<{
  schemaVersion: typeof VISUAL_BOUNDARY_SCHEMA_VERSION;
  source: typeof VISUAL_BOUNDARY_SOURCE;
  analysisVersion: typeof SCENE_CHANGE_DETECTION_VERSION;
  assetId: string;
  assetRevision: string | null;
  sourceRange: SourceRange;
  timestampBasis: "requested-seek-and-rounded-current-time";
  boundaries: readonly Boundary[];
  coverage: Coverage;
  clip: Readonly<{
    analysisVersion: string;
    status: "available" | "unavailable";
    scoreBasis: "relative-to-label-set";
    reason: string | null;
    frames: readonly ClipSummary[];
  }>;
}>;

function invalid(): never {
  throw new TypeError("Invalid visual boundary evidence.");
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid();
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== keys.length || keys.some((key) => !Object.hasOwn(result, key))) invalid();
  return result;
}

function boundedText(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /\p{Cc}/u.test(value)) invalid();
  return value;
}

function integer(value: unknown, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) invalid();
  return value;
}

function score(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) invalid();
  return value;
}

function list<T>(value: unknown, max: number, parse: (item: unknown) => T): readonly T[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  return Object.freeze(Array.from(value, parse));
}

function range(value: unknown, duration: number): SourceRange {
  const row = record(value, ["startMs", "endMs"]);
  const startMs = integer(row.startMs, duration);
  const endMs = integer(row.endMs, duration);
  if (endMs <= startMs) invalid();
  return Object.freeze({ startMs, endMs });
}

const METRICS = ["rgbHistogramDistance", "spatialColorDistance", "spatialColorStructureDistance",
  "spatialLuminanceDistance", "meanLuminanceDistance", "combinedDistance"] as const;

export function parseVisualBoundaryEvidence(value: unknown, expected?: Pick<VisualBoundaryAssetIdentity, "assetId" | "durationMs">): VisualBoundaryEvidence {
  const row = record(value, ["schemaVersion", "source", "analysisVersion", "assetId", "assetRevision",
    "sourceRange", "timestampBasis", "boundaries", "coverage", "clip"]);
  if (row.schemaVersion !== VISUAL_BOUNDARY_SCHEMA_VERSION || row.source !== VISUAL_BOUNDARY_SOURCE
    || row.analysisVersion !== SCENE_CHANGE_DETECTION_VERSION
    || row.timestampBasis !== "requested-seek-and-rounded-current-time") invalid();
  const assetId = boundedText(row.assetId, 512);
  const assetRevision = row.assetRevision === null ? null : boundedText(row.assetRevision, 80);
  const sourceRange = range(row.sourceRange, 86_400_000);
  const duration = sourceRange.endMs;
  if (sourceRange.startMs !== 0 || (expected && (assetId !== expected.assetId || duration !== expected.durationMs))) invalid();
  const sample = (value: unknown): Sample => {
    const sample = record(value, ["requestedTimeMs", "sourceTimeMs"]);
    return Object.freeze({ requestedTimeMs: integer(sample.requestedTimeMs, duration - 1), sourceTimeMs: integer(sample.sourceTimeMs, duration) });
  };
  const boundaries = list(row.boundaries, 8, (value): Boundary => {
    const b = record(value, ["status", "classification", "range", "before", "after", "uncertaintyMs", "metrics", "reason"]);
    // Verification needs an independent provenance contract. This producer cannot issue it.
    if (b.status !== "candidate-only" && b.status !== "inferred") invalid();
    if (b.classification !== "abrupt-visual-change" && b.classification !== "possible-gradual-or-continuous"
      && b.classification !== "black-level-transition-candidate") invalid();
    if (b.status === "inferred" && b.classification !== "abrupt-visual-change") invalid();
    const bracket = range(b.range, duration);
    const before = sample(b.before);
    const after = sample(b.after);
    const uncertaintyMs = integer(b.uncertaintyMs, duration);
    if (bracket.startMs !== before.requestedTimeMs || bracket.endMs !== after.requestedTimeMs
      || uncertaintyMs !== bracket.endMs - bracket.startMs || before.sourceTimeMs > after.sourceTimeMs) invalid();
    const metrics = record(b.metrics, METRICS);
    return Object.freeze({ status: b.status, classification: b.classification, range: bracket, before, after, uncertaintyMs,
      metrics: Object.freeze(Object.fromEntries(METRICS.map((key) => [key, score(metrics[key])]))) as Boundary["metrics"],
      reason: boundedText(b.reason, 320) });
  });
  const c = record(row.coverage, ["status", "sampledTimesMs", "budgetReached", "extraDecodeCount", "gaps", "reasons"]);
  const status = c.status;
  if (status !== "sampled" && status !== "coverage-incomplete" && status !== "unavailable" && status !== "stale") invalid();
  if (typeof c.budgetReached !== "boolean") invalid();
  const sampledTimesMs = list(c.sampledTimesMs, 23, (time) => integer(time, duration - 1));
  const timeSet = new Set(sampledTimesMs);
  const gaps = list(c.gaps, 8, (value) => {
    const g = record(value, ["startMs", "endMs", "reason"]);
    return Object.freeze({ ...range({ startMs: g.startMs, endMs: g.endMs }, duration), reason: boundedText(g.reason, 320) });
  });
  const reasons = list(c.reasons, 8, (reason) => boundedText(reason, 240));
  if (timeSet.size !== sampledTimesMs.length || boundaries.some((b) => !timeSet.has(b.range.startMs) || !timeSet.has(b.range.endMs))) invalid();
  if (status === "sampled" && (sampledTimesMs.length < 2 || c.budgetReached || gaps.length || reasons.length)) invalid();
  if ((status === "stale" || status === "unavailable") && (boundaries.length || gaps.length || sampledTimesMs.length || !reasons.length)) invalid();
  const extraDecodeCount = integer(c.extraDecodeCount, 18);
  const k = record(row.clip, ["analysisVersion", "status", "scoreBasis", "frames", "reason"]);
  if ((k.status !== "available" && k.status !== "unavailable") || k.scoreBasis !== "relative-to-label-set") invalid();
  const frames = list(k.frames, 5, (value) => {
    const f = record(value, ["sourceTimeMs", "predictions"]);
    const predictions = list(f.predictions, 2, (value) => {
      const p = record(value, ["label", "score"]);
      return Object.freeze({ label: boundedText(p.label, 120), score: score(p.score) });
    });
    if (!predictions.length || new Set(predictions.map((p) => p.label)).size !== predictions.length) invalid();
    return Object.freeze({ sourceTimeMs: integer(f.sourceTimeMs, duration), predictions });
  });
  if ((k.status === "available") !== Boolean(frames.length)
    || (k.status === "available" && k.reason !== null)
    || new Set(frames.map((f) => f.sourceTimeMs)).size !== frames.length
    || (status === "stale" && frames.length)
    || (!assetRevision && (status === "sampled" || status === "coverage-incomplete" || frames.length))) invalid();
  const result: VisualBoundaryEvidence = Object.freeze({
    schemaVersion: VISUAL_BOUNDARY_SCHEMA_VERSION, source: VISUAL_BOUNDARY_SOURCE,
    analysisVersion: SCENE_CHANGE_DETECTION_VERSION, assetId, assetRevision, sourceRange,
    timestampBasis: "requested-seek-and-rounded-current-time", boundaries,
    coverage: Object.freeze({ status, sampledTimesMs, budgetReached: c.budgetReached, extraDecodeCount, gaps, reasons }),
    clip: Object.freeze({ analysisVersion: boundedText(k.analysisVersion, 120), status: k.status, scoreBasis: k.scoreBasis, frames,
      reason: k.status === "available" ? null : boundedText(k.reason, 240) }),
  });
  if (new TextEncoder().encode(JSON.stringify(result)).length > MAX_VISUAL_BOUNDARY_EVIDENCE_BYTES) invalid();
  return result;
}

function reason(text: string, limit: number): string {
  return text.replace(/\p{Cc}/gu, " ").trim().slice(0, limit) || "未记录具体原因";
}

export function createVisualBoundaryEvidence(
  identity: VisualBoundaryAssetIdentity,
  detection: SceneChangeDetectionResult | undefined,
  clipVersion: string,
  frames: readonly ClipSummary[] = [],
  unavailableReason = "当前素材没有可用的画面检测记录。",
  stale = false,
  clipFailureReason = "缺少可用的本地 CLIP 语义分类。",
): VisualBoundaryEvidence {
  if (detection && (detection.assetId !== identity.assetId || detection.version !== SCENE_CHANGE_DETECTION_VERSION
    || detection.candidates.some((candidate) => candidate.assetId !== identity.assetId || candidate.boundaryType === "verified"))) invalid();
  const coverage = detection
    ? {
        status: detection.status === "coverage-incomplete" ? "coverage-incomplete" : "sampled",
        sampledTimesMs: detection.sampledTimesMs, budgetReached: detection.samplingBudgetReached,
        extraDecodeCount: detection.extraVisualDecodeFrameCount,
        gaps: detection.uncoveredIntervals.map((gap) => ({ ...gap, reason: reason(gap.reason, 320) })),
        reasons: detection.failureReasons.slice(0, 8).map((message) => reason(message, 240)),
      }
    : { status: stale ? "stale" : "unavailable", sampledTimesMs: [], budgetReached: false,
        extraDecodeCount: 0, gaps: [], reasons: [reason(unavailableReason, 240)] };
  return parseVisualBoundaryEvidence({
    schemaVersion: VISUAL_BOUNDARY_SCHEMA_VERSION, source: VISUAL_BOUNDARY_SOURCE,
    analysisVersion: SCENE_CHANGE_DETECTION_VERSION, assetId: identity.assetId, assetRevision: identity.revision,
    sourceRange: { startMs: 0, endMs: identity.durationMs }, timestampBasis: "requested-seek-and-rounded-current-time",
    boundaries: detection?.candidates.map((b) => ({
      status: b.boundaryType === "inferred" ? "inferred" : "candidate-only", classification: b.classification,
      range: b.candidateRange, before: b.beforeSample, after: b.afterSample,
      uncertaintyMs: b.timeUncertaintyMs, metrics: b.visualMetrics, reason: reason(b.reason, 320),
    })) ?? [],
    coverage,
    clip: { analysisVersion: clipVersion, status: frames.length ? "available" : "unavailable", scoreBasis: "relative-to-label-set", frames,
      reason: frames.length ? null : reason(clipFailureReason, 240) },
  }, identity);
}

export function currentVisualBoundaryEvidence(value: unknown, identity: VisualBoundaryAssetIdentity): VisualBoundaryEvidence {
  if (value === undefined) return createVisualBoundaryEvidence(identity, undefined, "unavailable");
  try {
    const evidence = parseVisualBoundaryEvidence(value, identity);
    if (evidence.assetRevision === identity.revision
      && (identity.revision || evidence.coverage.status === "unavailable" || evidence.coverage.status === "stale")) return evidence;
  } catch {
    // Unknown or malformed versions require fresh sampling.
  }
  return createVisualBoundaryEvidence(identity, undefined, "unavailable", [], "素材版本或证据格式无法核对，请重新取样。", true);
}
