import { CLIP_ANALYSIS_VERSION } from "./editor-clip-evidence.ts";
import { detectVideoSceneChanges } from "./editor-scene-change-detection.ts";
import { analyzeVideoAssetTwoStage, type TwoStageVideoAnalysisInput } from "./editor-video-analysis.ts";
import { captureFrameSamplesAtTimes, captureVisualFrameSignaturesAtTimes, type FrameSample, type FrameSamplingSource } from "./editor-video-sampling.ts";
import { createVisualBoundaryEvidence, type VisualBoundaryEvidence } from "./editor-visual-boundary-evidence.ts";

export type VisualReviewFrame = Readonly<{
  source: "detector" | "clip";
  sourceTimeMs: number;
  requestedTimeMs?: number;
  image: string;
}>;
export type VisualReviewAnalysis = Readonly<{
  evidence: VisualBoundaryEvidence;
  frames: readonly VisualReviewFrame[];
  semantic?: Awaited<ReturnType<typeof analyzeVideoAssetTwoStage>>;
}>;

export async function analyzeVideoForVisualReview(input: Readonly<{
  source: FrameSamplingSource & { assetDurationMs: number };
  revision: string;
  classifyFrame: TwoStageVideoAnalysisInput["classifyFrame"];
  labelMap?: TwoStageVideoAnalysisInput["labelMap"];
  detailedSampling?: boolean;
  signal?: AbortSignal;
}>): Promise<VisualReviewAnalysis> {
  const { source, signal } = input;
  const identity = { assetId: source.assetId, durationMs: source.assetDurationMs, revision: input.revision };
  const coarse: FrameSample[] = [];
  let semantic: VisualReviewAnalysis["semantic"];
  let clipFailure: string | undefined;
  try {
    semantic = await analyzeVideoAssetTwoStage({
      assetId: identity.assetId, assetDurationMs: identity.durationMs,
      analysisVersion: CLIP_ANALYSIS_VERSION, createdAt: new Date().toISOString(),
      detailedSampling: input.detailedSampling, signal, labelMap: input.labelMap,
      captureFrames: async (times, stage) => {
        const samples = await captureFrameSamplesAtTimes(source, times);
        if (stage === "coarse") coarse.push(...samples);
        return samples;
      },
      classifyFrame: input.classifyFrame,
    });
  } catch (error) {
    signal?.throwIfAborted();
    clipFailure = error instanceof Error ? error.message : "本地 CLIP 语义分析失败。";
  }
  const clipFrames = [...new Map(semantic?.analysis.segments.flatMap((segment) =>
    (segment.visualEvidence?.frames ?? []).map((frame) => [frame.sourceTimeMs, frame] as const))).values()]
    .sort((a, b) => a.sourceTimeMs - b.sourceTimeMs);
  const clipPreviewFrames = clipFrames.length <= 5 ? clipFrames
    : Array.from({ length: 5 }, (_, n) => clipFrames[Math.round(n * (clipFrames.length - 1) / 4)]);
  const clipSummary = clipPreviewFrames.map((frame) => ({
    sourceTimeMs: frame.sourceTimeMs,
    predictions: [...frame.predictions].sort((a, b) => b.score - a.score).slice(0, 2)
      .map(({ label, score }) => ({ label, score })),
  }));
  const detectorFrames = new Map<number, VisualReviewFrame>();
  const retain = (sample: { sourceTimeMs: number; requestedTimeMs?: number }, image: string) => {
    if (sample.requestedTimeMs !== undefined && image.length <= 64_000) {
      detectorFrames.set(sample.requestedTimeMs, { source: "detector", sourceTimeMs: sample.sourceTimeMs, requestedTimeMs: sample.requestedTimeMs, image });
    }
  };
  for (const frame of coarse) retain(frame, frame.image);
  let evidence: VisualBoundaryEvidence;
  try {
    const detection = await detectVideoSceneChanges({
      assetId: identity.assetId, assetDurationMs: identity.durationMs, seedSamples: coarse,
      captureFrames: (times, detectorSignal) => captureVisualFrameSignaturesAtTimes(
        source, times, signal ? AbortSignal.any([signal, detectorSignal]) : detectorSignal, retain,
      ),
    });
    signal?.throwIfAborted();
    evidence = createVisualBoundaryEvidence(identity, detection, CLIP_ANALYSIS_VERSION, clipSummary, undefined, false, clipFailure);
  } catch (error) {
    signal?.throwIfAborted();
    evidence = createVisualBoundaryEvidence(identity, undefined, CLIP_ANALYSIS_VERSION, clipSummary,
      error instanceof Error ? error.message : "未能生成有效的画面检测证据。", false, clipFailure);
  }
  const previewTimes = [...new Set(evidence.boundaries.flatMap((b) => [b.before.requestedTimeMs, b.after.requestedTimeMs]))];
  if (!previewTimes.length) previewTimes.push(...evidence.coverage.sampledTimesMs.slice(0, 3));
  const frames: VisualReviewFrame[] = previewTimes.flatMap((time) => {
    const frame = detectorFrames.get(time);
    return frame ? [frame] : [];
  });
  for (const frame of clipPreviewFrames) {
    if (frame.image.length <= 128_000) frames.push({ source: "clip", sourceTimeMs: frame.sourceTimeMs, image: frame.image });
  }
  return Object.freeze({ evidence, frames: Object.freeze(frames), ...(semantic ? { semantic } : {}) });
}
