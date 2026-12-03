import { captureFrameSamplesAtTimes, captureVisualFrameSignaturesAtTimes, createCoarseFrameSampleTimes,
  type FrameSample, type FrameSamplingSource } from "./editor-video-sampling.ts";
import { compareVisualFrameSignatures, detectVideoSceneChanges } from "./editor-scene-change-detection.ts";
import { createVisualBoundaryEvidence, type VisualBoundaryEvidence } from "./editor-visual-boundary-evidence.ts";
import { CLIP_ANALYSIS_VERSION, CLIP_MODEL_SOURCE } from "./editor-clip-evidence.ts";
import { frameImageSha256, JPEG_DATA_PREFIX } from "../supabase/functions/_shared/ai-tasks/frame-vision-contract.ts";
import { isClinicalLyricAction, lyricActionLabel, lyricActionObservation } from "./editor-lyric-actions.ts";
import type { FrameVisionEvidence } from "./editor/FrameVisionPanel.tsx";

export const LOCAL_VIDEO_SEARCH = Object.freeze({
  version: "medclip.local-video-search.v1", maxDurationMs: 15_000, maxFrames: 8,
  maxFrameBytes: 44 * 1024, maxRequestBytes: 512 * 1024, maxRequirementChars: 160, maxTextSegments: 12, maxActionLabels: 24, timeoutMs: 45_000,
} as const);

type VideoSource = FrameSamplingSource & { assetDurationMs: number };
type Prediction = Readonly<{ label: string; score: number; cosineSimilarity?: number }>;
type SearchFrame = Readonly<{
  assetId: string; frameId: string; requestedTimeMs: number; sourceTimeMs: number; jpegSha256: string; image: string;
}>;

export type LocalVideoSearchRequest = Readonly<{
  version: typeof LOCAL_VIDEO_SEARCH.version;
  assetId: string;
  sourceAssetDigest: string;
  durationMs: number;
  requirement: string;
  frames: readonly SearchFrame[];
}>;

const sceneColors = [
  [/红色画面/, "an entirely red screen"], [/绿色画面/, "an entirely green screen"],
  [/蓝色画面/, "an entirely blue screen"], [/黄色画面/, "an entirely yellow screen"],
  [/紫色画面/, "an entirely purple screen"], [/橙色画面/, "an entirely orange screen"],
  [/白色画面/, "an entirely white screen"], [/青色画面/, "an entirely cyan screen"],
] as const;
const spans = [
  [/(校园建筑|校园大楼|学校建筑)/i, "a school campus building"],
  [/(课堂教学|课堂授课)/i, "a teacher giving a lesson in a classroom"],
  [/(学生学习|学生读书|学生做笔记)/i, "students studying at a desk"],
  [/(保温杯|水杯|马克杯|杯子|\bmug\b|\bthermos\b)/i, "an insulated tumbler or mug"],
  [/(讲授|讲课|讲解|课件|投影|幻灯片|\bslide[s]?\b|\blecture\b)/i, "a screen displaying lecture slides"],
  [/(教材|书页|书本|打开的书|笔记本|笔记|\bbook\b|\btextbook\b)/i, "an open textbook with printed pages"],
  [/(室内|房间|\bindoors?\b)/i, "an indoor room"],
  [/(室外|户外|\boutdoors?\b)/i, "an outdoor scene"],
  [/(操作演示|动手操作|实操|操作步骤|\bhands.on demonstration\b)/i, "hands demonstrating a procedure with tools"],
] as const;

function subjectText(value: string) {
  return value.trim().replace(/^(?:先\s*(?:展示|放|显示|呈现)|请先\s*(?:展示|放|显示|呈现))\s*/, "").replace(/^(?:请\s*)?(?:找到|查找|寻找|保留|找出|定位|先找|先保留)\s*(?:视频中)?\s*(?:出现|展示|显示|含有)?/, "")
    .replace(/^(?:展示|显示|出现|呈现|有)/, "").replace(/(?:的)?(?:候选)?(?:视频)?片段[。.!！]?$/, "").trim();
}

export function searchSubjects(requirement: string): string[] {
  const value = requirement.trim();
  if (!value || value.length > LOCAL_VIDEO_SEARCH.maxRequirementChars) throw new Error("请输入要查找的画面内容，最多 160 字。");
  const clauses = value.split(/(?:[，,。；;]\s*)?(?:然后|随后|再接上|再接|再找|接着|其次|\band then\b|\bthen\b)\s*/i);
  const subjects = clauses.map(subjectText).filter(Boolean);
  if (subjects.length === 0 || subjects.length > 2 || new Set(subjects).size !== subjects.length) {
    throw new Error("请描述一个画面，或用「再接上」连接两个不同画面。");
  }
  return subjects;
}

function promptFor(subject: string) {
  const actionLabel = lyricActionLabel(subject);
  if (actionLabel) return actionLabel;
  const aliases = [...spans, ...sceneColors].filter(([pattern]) => pattern.test(subject)).map(([, english]) => english);
  return aliases.length ? aliases.join(" and ") : subject;
}

function words(value: string) {
  const normalized = value.toLowerCase();
  const parts = normalized.match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? [];
  return new Set(parts.flatMap((part) => /\p{Script=Han}/u.test(part)
    ? Array.from({ length: Math.max(0, part.length - 1) }, (_, i) => part.slice(i, i + 2))
    : [part]));
}

export function observationOverlap(subject: string, description: string): number {
  const tokens = words(subject);
  if (!tokens.size) return 0;
  const affirmative = description.split(/[，。；！？,.;!?]/).filter((clause) =>
    !/(没有|未(?:见|进行|展示|出现|呈现|观察|显示|能|做)|看不清|无法|不能|不确定|\b(?:not|without|absent)\b)/i.test(clause)).join(" ");
  const observation = lyricActionObservation(subject, affirmative);
  if (observation !== undefined) return observation ? 0.8 : 0;
  const concepts = spans.filter(([pattern]) => pattern.test(subject));
  const evidence = words(affirmative);
  const lexicalScore = [...tokens].filter((token) => evidence.has(token)).length / tokens.size;
  if (concepts.length) return concepts.every(([pattern]) => pattern.test(affirmative)) ? Math.max(lexicalScore, 0.65) : 0;
  return tokens.size >= 2 ? lexicalScore : 0;
}

function frameBytes(image: string) {
  if (!image.startsWith(JPEG_DATA_PREFIX)) return Infinity;
  const length = image.length - JPEG_DATA_PREFIX.length;
  if (length % 4 !== 0 || length > 4 * Math.ceil(LOCAL_VIDEO_SEARCH.maxFrameBytes / 3)) return Infinity;
  try {
    const encoded = image.slice(JPEG_DATA_PREFIX.length);
    const bytes = atob(encoded);
    if (btoa(bytes) !== encoded || !bytes.startsWith("\xff\xd8") || !bytes.endsWith("\xff\xd9")) return Infinity;
    return bytes.length;
  } catch { return Infinity; }
}

export async function validateLocalVideoSearch(request: LocalVideoSearchRequest): Promise<number> {
  if (!request.requirement.trim() || request.requirement.length > LOCAL_VIDEO_SEARCH.maxRequirementChars
    || request.version !== LOCAL_VIDEO_SEARCH.version || !request.assetId || request.assetId.length > 128
    || !/^[a-f0-9]{64}$/.test(request.sourceAssetDigest)
    || !Number.isSafeInteger(request.durationMs) || request.durationMs < 1 || request.durationMs > LOCAL_VIDEO_SEARCH.maxDurationMs
    || request.frames.length < 1 || request.frames.length > LOCAL_VIDEO_SEARCH.maxFrames) throw new Error("多帧分析请求超出本地预算。");
  const frameIds = new Set<string>(), digests = new Set<string>();
  let prior = -1;
  for (const frame of request.frames) {
    if (frame.assetId !== request.assetId || !/^[a-f0-9]{64}$/.test(frame.jpegSha256) || digests.has(frame.jpegSha256)
      || !frame.frameId || frame.frameId.length > 128 || frameIds.has(frame.frameId)
      || !Number.isSafeInteger(frame.requestedTimeMs) || frame.requestedTimeMs < 0 || frame.requestedTimeMs >= request.durationMs
      || !Number.isSafeInteger(frame.sourceTimeMs) || frame.sourceTimeMs <= prior || frame.sourceTimeMs >= request.durationMs
      || frameBytes(frame.image) > LOCAL_VIDEO_SEARCH.maxFrameBytes
      || frame.jpegSha256 !== await frameImageSha256(frame.image)) throw new Error("存在无效或重复的本地取样。");
    prior = frame.sourceTimeMs;
    frameIds.add(frame.frameId);
    digests.add(frame.jpegSha256);
  }
  const requestBytes = new TextEncoder().encode(JSON.stringify(request)).length;
  if (requestBytes > LOCAL_VIDEO_SEARCH.maxRequestBytes) throw new Error("多帧分析请求超出字节预算。");
  return requestBytes;
}

export function selectRepresentativeFrames(samples: readonly FrameSample[], boundary: VisualBoundaryEvidence, durationMs: number) {
  const sorted = samples.filter((sample) => sample.visualSignature && frameBytes(sample.image) <= LOCAL_VIDEO_SEARCH.maxFrameBytes
    && sample.sourceTimeMs < durationMs).sort((a, b) => a.sourceTimeMs - b.sourceTimeMs);
  const selected: FrameSample[] = [];
  const add = (sample: FrameSample | undefined) => {
    if (!sample || selected.length >= LOCAL_VIDEO_SEARCH.maxFrames || selected.some((chosen) =>
      chosen.sourceTimeMs === sample.sourceTimeMs || chosen.image === sample.image
      || compareVisualFrameSignatures(chosen.visualSignature!, sample.visualSignature!).combinedDistance < 0.018)) return;
    selected.push(sample);
  };
  const nearest = (time: number) => sorted.reduce<FrameSample | undefined>((best, sample) =>
    !best || Math.abs(sample.sourceTimeMs - time) < Math.abs(best.sourceTimeMs - time) ? sample : best, undefined);
  for (const part of [0.1, 0.35, 0.65, 0.9]) add(nearest(durationMs * part));
  const jumps = [...boundary.boundaries].sort((a, b) =>
    Number(b.status === "inferred") - Number(a.status === "inferred") || b.metrics.combinedDistance - a.metrics.combinedDistance);
  for (const jump of jumps.slice(0, 2)) {
    add(nearest(jump.before.sourceTimeMs));
    add(nearest(jump.after.sourceTimeMs));
  }
  const adjacentChanges = sorted.slice(1).map((frame, index) => ({ frame, score:
    compareVisualFrameSignatures(sorted[index].visualSignature!, frame.visualSignature!).combinedDistance }));
  adjacentChanges.sort((a, b) => b.score - a.score).forEach(({ frame }) => add(frame));
  return selected.sort((a, b) => a.sourceTimeMs - b.sourceTimeMs);
}

export type SearchHit = Readonly<{
  subject: string; sourceTimeMs: number; frameId: string; source: "LIVE_UPSTREAM" | "LOCAL_CLIP" | "OFFLINE_FIXTURE" | "USER_CONFIRMED";
  requestId?: string; model?: string; description?: string; uncertainty?: string; previewImage?: string; score: number; cosineSimilarity?: number;
}>;
export type SearchBoundary = Readonly<{
  startMs: number; endMs: number; estimateMs: number; confidence: "stronger-visual-change" | "low";
  classification: VisualBoundaryEvidence["boundaries"][number]["classification"];
}>;
export type LocalVideoSearchResult = Readonly<{
  request: LocalVideoSearchRequest; requestBytes: number; boundaryEvidence: VisualBoundaryEvidence;
  hits: readonly (SearchHit | null)[]; boundary: SearchBoundary | null;
  reviewWindow: { startMs: number; endMs: number } | null;
  singleReviewRange: { startMs: number; endMs: number } | null;
  frames: readonly (SearchFrame & { predictions: readonly Prediction[] })[];
  clipError: boolean; elapsedMs: number; observation?: FrameVisionEvidence;
}>;

type RankingInput = {
  request: LocalVideoSearchRequest;
  boundaryEvidence: VisualBoundaryEvidence;
  frames: LocalVideoSearchResult["frames"];
  observation?: FrameVisionEvidence | null;
  ownerUserId?: string;
  classifierSource: "LOCAL_CLIP" | "OFFLINE_FIXTURE";
  compareAssets?: boolean;
  minHitSpacingMs?: number;
};

export function rankVideoSubject(subject: string, input: RankingInput): SearchHit[] {
  const { request, frames, observation, classifierSource } = input;
  const trusted = observation?.source === "LIVE_UPSTREAM" && observation.ownerUserId === input.ownerUserId && !!input.ownerUserId
    && observation.assetId === request.assetId && observation.sourceAssetDigest === request.sourceAssetDigest ? observation : null;
  const saved = trusted?.observations.map((frame) => ({ frame, score: observationOverlap(subject, frame.description) }))
    .sort((a, b) => b.score - a.score) ?? [];
  const supportedConcept = Boolean(lyricActionLabel(subject)) || [...spans, ...sceneColors].some(([pattern]) => pattern.test(subject));
  const observations: SearchHit[] = saved
    .filter((row) => row.score >= (supportedConcept ? 0.5 : 0.7) && row.frame.sourceSampleTimeMs >= 0
      && row.frame.sourceSampleTimeMs < request.durationMs)
    .map(({ frame, score }) => ({ subject, sourceTimeMs: frame.sourceSampleTimeMs, frameId: frame.frameId, source: "LIVE_UPSTREAM",
      requestId: trusted?.requestId, description: frame.description, uncertainty: frame.uncertainty, previewImage: frame.previewImage, score }));
  // The current CLIP text encoder is used with known English labels. A high
  // relative score alone cannot establish arbitrary Chinese phrase matching.
  if (!supportedConcept && /\p{Script=Han}/u.test(subject)) return observations;
  const label = promptFor(subject);
  const local: SearchHit[] = frames.flatMap((frame) => {
    const prediction = frame.predictions.find((item) => item.label === label);
    const alternate = Math.max(0, ...frame.predictions.filter((item) => item.label !== label).map((item) => item.score));
    if (!prediction) return [];
    // Objects can coexist with stronger labels. Cross-asset lookup compares the same
    // label across videos, while keeping an absolute similarity and relative relevance floor.
    const cosine = prediction.cosineSimilarity ?? 0;
    if (isClinicalLyricAction(subject) && (cosine < 0.26 || prediction.score <= alternate + 0.02)) return [];
    const crossAssetFloor = lyricActionLabel(subject) ? Math.min(0.2, 1.7 / frame.predictions.length) : 0.2;
    if (input.compareAssets ? prediction.score < crossAssetFloor || cosine < 0.24
      : prediction.score < 0.55 || prediction.score - alternate < 0.14 || (classifierSource === "LOCAL_CLIP" && cosine < 0.23)) return [];
    return [{ subject, sourceTimeMs: frame.sourceTimeMs, frameId: frame.frameId, source: classifierSource,
      ...(classifierSource === "LOCAL_CLIP" ? { model: CLIP_MODEL_SOURCE.id } : {}), previewImage: frame.image, score: prediction.score, cosineSimilarity: prediction.cosineSimilarity }];
  }).sort((a, b) => input.compareAssets ? (b.cosineSimilarity ?? 0) - (a.cosineSimilarity ?? 0) : b.score - a.score);
  const choices: SearchHit[] = [];
  for (const hit of [...observations, ...local]) {
    if (choices.some((other) => Math.abs(hit.sourceTimeMs - other.sourceTimeMs) < (input.minHitSpacingMs ?? 900))) continue;
    choices.push(hit);
    if (choices.length === 3) break;
  }
  return choices;
}

export function rankVideoSearch(input: RankingInput & { selectedHits?: readonly (SearchHit | null)[] }) {
  const { request, boundaryEvidence } = input;
  const subjects = input.selectedHits?.map((hit) => hit?.subject ?? "") ?? searchSubjects(request.requirement);
  const hits = input.selectedHits ?? subjects.map((subject) => rankVideoSubject(subject, input)[0] ?? null);
  const [a, b] = hits;
  const reviewWindow = hits.length === 2 && a && b && a.sourceTimeMs < b.sourceTimeMs ? { startMs: a.sourceTimeMs, endMs: b.sourceTimeMs } : null;
  const candidates = reviewWindow && boundaryEvidence.assetId === request.assetId && boundaryEvidence.assetRevision === request.sourceAssetDigest
    && ["sampled", "coverage-incomplete"].includes(boundaryEvidence.coverage.status)
    ? boundaryEvidence.boundaries.filter((entry) => entry.range.startMs >= reviewWindow.startMs && entry.range.endMs <= reviewWindow.endMs
      && entry.range.endMs - entry.range.startMs >= 2
      && entry.classification !== "black-level-transition-candidate") : [];
  const ranked = [...candidates].sort((left, right) => Number(right.status === "inferred") - Number(left.status === "inferred")
    || right.metrics.combinedDistance - left.metrics.combinedDistance);
  const selected = ranked[0];
  const boundary: SearchBoundary | null = selected ? { ...selected.range,
    estimateMs: Math.round((selected.range.startMs + selected.range.endMs) / 2),
    confidence: selected.status === "inferred" && boundaryEvidence.coverage.status === "sampled" ? "stronger-visual-change" : "low",
    classification: selected.classification } : null;
  const nearby = subjects.length === 1 && a && boundaryEvidence.assetId === request.assetId
    && boundaryEvidence.assetRevision === request.sourceAssetDigest && boundaryEvidence.coverage.status === "sampled"
    ? boundaryEvidence.boundaries.filter((entry) => entry.status === "inferred" && entry.classification === "abrupt-visual-change") : [];
  const before = a ? nearby.filter((entry) => entry.range.endMs < a.sourceTimeMs).sort((x, y) => y.range.endMs - x.range.endMs)[0] : undefined;
  const after = a ? nearby.filter((entry) => entry.range.startMs > a.sourceTimeMs).sort((x, y) => x.range.startMs - y.range.startMs)[0] : undefined;
  const singleReviewRange = before || after ? { startMs: before?.range.endMs ?? 0, endMs: after?.range.startMs ?? request.durationMs } : null;
  return { hits, reviewWindow, boundary, singleReviewRange };
}

export function videoSearchLabels(subjects: readonly string[]) {
  const usesColors = subjects.some((subject) => sceneColors.some(([pattern]) => pattern.test(subject)));
  const contrast = usesColors ? sceneColors : spans.filter(([, prompt]) => !/school campus|teacher giving|students studying/.test(prompt));
  const distractors = subjects.some(isClinicalLyricAction)
    ? ["medical equipment resting unused on a table", "a textbook illustration of a medical procedure", "a person sitting still without an examination"]
    : [];
  return [...new Set([...subjects.map(promptFor), ...distractors, ...contrast.map(([, prompt]) => prompt), "unrelated footage or a different scene"])].sort();
}

export function normalizeVideoTargets(subjects: readonly string[], limit = 24) {
  if (!subjects.length) throw new Error("分析目标为空，请检查字幕或画面目标。");
  const normalized = subjects.map(subject => subject.trim().replace(/\s+/gu, " "));
  if (normalized.some(subject => !subject)) throw new Error("分析目标包含空文字，请检查字幕。");
  if (normalized.some(subject => subject.length > LOCAL_VIDEO_SEARCH.maxRequirementChars)) throw new Error("单个分析目标超过 160 字，请拆分该字幕。");
  const unique = [...new Set(normalized)];
  if (unique.length > limit) throw new Error("不同分析目标超过 " + limit + " 个，请分批分析。");
  return unique;
}

export async function locateVideoContent(input: {
  source: VideoSource; sourceAssetDigest: string; requirement: string; signal: AbortSignal;
  classify: (image: string, labels: string[], signal: AbortSignal) => Promise<readonly Prediction[]>;
  classifierSource: "LOCAL_CLIP" | "OFFLINE_FIXTURE";
  ownerUserId?: string;
  observation?: FrameVisionEvidence | null;
  matchingSubjects?: readonly string[];
  cachedFrames?: LocalVideoSearchResult;
  actionSearch?: boolean;
  describeFrames?: (request: LocalVideoSearchRequest, signal: AbortSignal) => Promise<FrameVisionEvidence>;
}): Promise<LocalVideoSearchResult> {
  const start = performance.now();
  const { source, sourceAssetDigest, requirement } = input;
  const labelLimit = input.actionSearch ? LOCAL_VIDEO_SEARCH.maxActionLabels : LOCAL_VIDEO_SEARCH.maxTextSegments;
  const matchingSubjects = normalizeVideoTargets(input.matchingSubjects ?? searchSubjects(requirement), labelLimit);
  const labels = videoSearchLabels(matchingSubjects);
  const durationMs = source.assetDurationMs;
  if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > LOCAL_VIDEO_SEARCH.maxDurationMs) {
    throw new Error("本地多帧定位目前支持最长 15 秒的视频。");
  }
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(LOCAL_VIDEO_SEARCH.timeoutMs)]);
  let boundaryEvidence: VisualBoundaryEvidence;
  const selected: SearchFrame[] = [];
  if (input.cachedFrames?.request.assetId === source.assetId && input.cachedFrames.request.sourceAssetDigest === sourceAssetDigest
    && input.cachedFrames.request.durationMs === durationMs) {
    boundaryEvidence = input.cachedFrames.boundaryEvidence;
    selected.push(...input.cachedFrames.request.frames);
  } else {
    const coarse = createCoarseFrameSampleTimes(durationMs, true);
    const uniform = Array.from({ length: 7 }, (_, i) => Math.floor(durationMs * (i + 0.5) / 7));
    const samples = await captureFrameSamplesAtTimes(source, [...new Set([...coarse, ...uniform])].sort((a, b) => a - b), { signal });
    const detection = await detectVideoSceneChanges({
      assetId: source.assetId, assetDurationMs: durationMs,
      seedSamples: samples.filter((sample) => coarse.includes(sample.requestedTimeMs!)),
      captureFrames: (times, detectorSignal) => captureVisualFrameSignaturesAtTimes(source, times, AbortSignal.any([signal, detectorSignal])),
    });
    signal.throwIfAborted();
    boundaryEvidence = createVisualBoundaryEvidence({ assetId: source.assetId, durationMs, revision: sourceAssetDigest }, detection, CLIP_ANALYSIS_VERSION);

    const seen = new Set<string>();
    for (const frame of selectRepresentativeFrames(samples, boundaryEvidence, durationMs)) {
      const jpegSha256 = await frameImageSha256(frame.image);
      if (seen.has(jpegSha256)) continue;
      seen.add(jpegSha256);
      selected.push({ assetId: frame.assetId, frameId: crypto.randomUUID(), requestedTimeMs: frame.requestedTimeMs!,
        sourceTimeMs: frame.sourceTimeMs, jpegSha256, image: frame.image });
    }
  }
  if (!selected.length) throw new Error("没有可分析的不同画面。请核对视频是否能正常播放。");
  const request = { version: LOCAL_VIDEO_SEARCH.version, assetId: source.assetId, sourceAssetDigest, durationMs, requirement: requirement.trim(), frames: selected };
  let requestBytes = await validateLocalVideoSearch(request);
  const frames: LocalVideoSearchResult["frames"][number][] = [];
  if (input.describeFrames) {
    const observation = await input.describeFrames(request, signal);
    if (observation.source !== "LIVE_UPSTREAM" || !input.ownerUserId || observation.ownerUserId !== input.ownerUserId
      || observation.assetId !== source.assetId || observation.sourceAssetDigest !== sourceAssetDigest || !observation.observations.length)
      throw new Error("视觉结果的用户或视频绑定不匹配。");
    input = {...input, observation};
  }
  let clipError = false;
  const clipSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const classifyFrame = async (frame: SearchFrame) => {
    signal.throwIfAborted();
    let predictions: readonly Prediction[] = [];
    if (!input.describeFrames && !clipError) {
      try {
        predictions = (await input.classify(frame.image, labels, clipSignal))
          .filter((item) => labels.includes(item.label) && Number.isFinite(item.score) && item.score >= 0 && item.score <= 1);
        if (!predictions.length) clipError = true;
      } catch {
        signal.throwIfAborted();
        clipError = true;
      }
    }
    frames.push({ ...frame, predictions });
  }
  for (const frame of selected) await classifyFrame(frame);
  if (input.actionSearch && !input.describeFrames && !clipError && selected.length < LOCAL_VIDEO_SEARCH.maxFrames) {
    const originalFrameCount = selected.length;
    const candidates = matchingSubjects.flatMap((subject) => rankVideoSubject(subject,
      { ...input, request, boundaryEvidence, frames, compareAssets: true }).slice(0, 1));
    const times = new Set<number>();
    for (const hit of candidates) {
      for (const offset of [-420, 420]) {
        const t = hit.sourceTimeMs + offset;
        if (t >= 0 && t < durationMs && !selected.some((frame) => Math.abs(frame.sourceTimeMs - t) < 170)) times.add(t);
      }
    }
    const refine = [...times].slice(0, Math.min(2, LOCAL_VIDEO_SEARCH.maxFrames - selected.length));
    if (refine.length) {
      try {
        const samples = await captureFrameSamplesAtTimes(source, refine.sort((a, b) => a - b), { signal });
        for (const frame of samples) {
          if (frame.sourceTimeMs >= durationMs || frameBytes(frame.image) > LOCAL_VIDEO_SEARCH.maxFrameBytes) continue;
          const jpegSha256 = await frameImageSha256(frame.image);
          if (selected.some((prior) => prior.jpegSha256 === jpegSha256 || prior.sourceTimeMs === frame.sourceTimeMs)) continue;
          const sample = { assetId: frame.assetId, frameId: crypto.randomUUID(), requestedTimeMs: frame.requestedTimeMs!,
            sourceTimeMs: frame.sourceTimeMs, jpegSha256, image: frame.image };
          selected.push(sample);
          await classifyFrame(sample);
        }
      } catch { signal.throwIfAborted(); }
    }
    selected.sort((a, b) => a.sourceTimeMs - b.sourceTimeMs);
    frames.sort((a, b) => a.sourceTimeMs - b.sourceTimeMs);
    if (selected.length !== originalFrameCount) requestBytes = await validateLocalVideoSearch(request);
  }
  return { request, requestBytes, boundaryEvidence, frames, clipError, observation: input.observation ?? undefined, elapsedMs: Math.round(performance.now() - start),
    ...rankVideoSearch({ ...input, request, boundaryEvidence, frames,
      selectedHits: matchingSubjects.map((subject) => rankVideoSubject(subject, { ...input, request, boundaryEvidence, frames })[0] ?? null) }) };
}
