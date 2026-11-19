export const MAX_COARSE_VIDEO_FRAME_COUNT = 5;
export const MAX_FINE_VIDEO_FRAME_COUNT = 3;
export const MAX_FRAME_CAPTURE_REQUEST = 14;
export const FRAME_CAPTURE_CANVAS_SIZE = 384;
export const FRAME_CAPTURE_PROBE_SIZE = 64;
export const FRAME_CAPTURE_BACKGROUND_COLOR = "rgb(123, 117, 104)";
export const VISUAL_SIGNATURE_HISTOGRAM_BINS = 16;
export const VISUAL_SIGNATURE_GRID_SIZE = 8;

export type VisualFrameSignature = Readonly<{
  rgbHistogram: readonly number[];
  /** Per-cell RGB means add spatial color evidence without changing CLIP inputs. */
  rgbSpatialGrid: readonly number[];
  luminanceGrid: readonly number[];
  meanLuminance: number;
  isBlack: boolean;
}>;

export type FrameSample = Readonly<{
  assetId: string;
  sourceTimeMs: number;
  requestedTimeMs?: number;
  image: string;
  visualSignature?: VisualFrameSignature;
}>;

export type VisualFrameSample = Readonly<{
  assetId: string;
  sourceTimeMs: number;
  requestedTimeMs: number;
  visualSignature: VisualFrameSignature;
}>;

export type FrameSamplingSource = Readonly<{
  assetId: string;
  name: string;
  kind: "video" | "image";
  sourceUrl: string;
  assetDurationMs?: number;
}>;

export type FrameContainRect = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export class VideoFrameSamplingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VideoFrameSamplingError";
  }
}

function requireAssetId(value: string): string {
  if (!value || value !== value.trim() || value.length > 512 || /\u0000/.test(value)) {
    throw new VideoFrameSamplingError("Frame sampling requires a trusted asset ID.");
  }
  return value;
}

/** Contain the entire source image; never stretch or crop its geometry. */
export function calculateFrameContainRect(
  sourceWidth: number,
  sourceHeight: number,
  targetWidth = FRAME_CAPTURE_CANVAS_SIZE,
  targetHeight = FRAME_CAPTURE_CANVAS_SIZE,
): FrameContainRect {
  if (
    ![sourceWidth, sourceHeight, targetWidth, targetHeight].every(Number.isFinite)
    || sourceWidth <= 0
    || sourceHeight <= 0
    || targetWidth <= 0
    || targetHeight <= 0
  ) {
    throw new VideoFrameSamplingError("Frame dimensions must be positive finite numbers.");
  }
  const scale = Math.min(targetWidth / sourceWidth, targetHeight / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return Object.freeze({
    x: (targetWidth - width) / 2,
    y: (targetHeight - height) / 2,
    width,
    height,
  });
}

/** Only a fully black probe is skipped; dim but non-black scenes remain eligible. */
export function isBlackFramePixelData(data: ArrayLike<number>): boolean {
  if (data.length === 0 || data.length % 4 !== 0) return false;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index] > 2 || data[index + 1] > 2 || data[index + 2] > 2) return false;
  }
  return true;
}

/** Compact, browser-local evidence for change detection; values are normalized to [0, 1]. */
export function createVisualFrameSignature(
  data: ArrayLike<number>,
  width = FRAME_CAPTURE_PROBE_SIZE,
  height = FRAME_CAPTURE_PROBE_SIZE,
): VisualFrameSignature {
  if (
    !Number.isSafeInteger(width)
    || !Number.isSafeInteger(height)
    || width <= 0
    || height <= 0
    || data.length !== width * height * 4
  ) {
    throw new VideoFrameSamplingError("Visual signature pixels must match bounded frame dimensions.");
  }
  const histogram = new Array<number>(VISUAL_SIGNATURE_HISTOGRAM_BINS * 3).fill(0);
  const grid = new Array<number>(VISUAL_SIGNATURE_GRID_SIZE * VISUAL_SIGNATURE_GRID_SIZE).fill(0);
  const rgbGrid = new Array<number>(grid.length * 3).fill(0);
  const gridCounts = new Array<number>(grid.length).fill(0);
  let luminanceTotal = 0;
  const pixelCount = width * height;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pixelIndex = (y * width + x) * 4;
      const red = Number(data[pixelIndex]);
      const green = Number(data[pixelIndex + 1]);
      const blue = Number(data[pixelIndex + 2]);
      if (![red, green, blue].every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 255)) {
        throw new VideoFrameSamplingError("Visual signature contains an invalid color channel.");
      }
      const channels = [red, green, blue];
      for (let channel = 0; channel < channels.length; channel += 1) {
        const bin = Math.min(VISUAL_SIGNATURE_HISTOGRAM_BINS - 1,
          Math.floor(channels[channel] * VISUAL_SIGNATURE_HISTOGRAM_BINS / 256));
        histogram[channel * VISUAL_SIGNATURE_HISTOGRAM_BINS + bin] += 1;
      }
      const luminance = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
      const gridX = Math.min(VISUAL_SIGNATURE_GRID_SIZE - 1,
        Math.floor(x * VISUAL_SIGNATURE_GRID_SIZE / width));
      const gridY = Math.min(VISUAL_SIGNATURE_GRID_SIZE - 1,
        Math.floor(y * VISUAL_SIGNATURE_GRID_SIZE / height));
      const cell = gridY * VISUAL_SIGNATURE_GRID_SIZE + gridX;
      grid[cell] += luminance;
      rgbGrid[cell * 3] += red / 255;
      rgbGrid[cell * 3 + 1] += green / 255;
      rgbGrid[cell * 3 + 2] += blue / 255;
      gridCounts[cell] += 1;
      luminanceTotal += luminance;
    }
  }
  for (let index = 0; index < histogram.length; index += 1) histogram[index] /= pixelCount;
  for (let index = 0; index < grid.length; index += 1) {
    if (gridCounts[index] === 0) throw new VideoFrameSamplingError("Visual signature grid contains an empty cell.");
    grid[index] /= gridCounts[index];
    for (let channel = 0; channel < 3; channel += 1) {
      rgbGrid[index * 3 + channel] /= gridCounts[index];
    }
  }
  return Object.freeze({
    rgbHistogram: Object.freeze(histogram),
    rgbSpatialGrid: Object.freeze(rgbGrid),
    luminanceGrid: Object.freeze(grid),
    meanLuminance: luminanceTotal / pixelCount,
    isBlack: isBlackFramePixelData(data),
  });
}

export function createCoarseFrameSampleTimes(
  assetDurationMs: number,
  detailedSampling: boolean,
): readonly number[] {
  if (!Number.isFinite(assetDurationMs) || assetDurationMs <= 0) {
    throw new VideoFrameSamplingError("Video duration must be a positive finite number.");
  }
  const roundedDurationMs = Math.round(assetDurationMs);
  if (!Number.isSafeInteger(roundedDurationMs)) {
    throw new VideoFrameSamplingError("Video duration exceeds safe source timestamp precision.");
  }
  const durationMs = Math.max(1, roundedDurationMs);
  const ratios = detailedSampling && durationMs >= 45_000
    ? [0.08, 0.25, 0.5, 0.75, 0.92]
    : detailedSampling
      ? [0.1, 0.3, 0.5, 0.7, 0.9]
      : [0.15, 0.5, 0.85];
  const lastSafeTimestampMs = Math.max(0, durationMs - 1);
  return Object.freeze([...new Set(ratios.map((ratio) =>
    Math.min(lastSafeTimestampMs, Math.max(0, Math.round(durationMs * ratio)))))]);
}

export function createFineFrameSampleTimes(
  startMs: number,
  endMs: number,
): readonly number[] {
  if (
    !Number.isSafeInteger(startMs)
    || !Number.isSafeInteger(endMs)
    || startMs < 0
    || endMs <= startMs
  ) {
    throw new VideoFrameSamplingError("Fine sampling requires a valid source-relative range.");
  }
  const durationMs = endMs - startMs;
  const timestamps = [0.2, 0.5, 0.8].map((ratio) =>
    Math.min(endMs, startMs + Math.floor(durationMs * ratio)));
  return Object.freeze([...new Set(timestamps)]);
}

function waitForVideoMetadata(video: HTMLVideoElement, name: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      video.onloadedmetadata = null;
      video.onerror = null;
    };
    const abort = () => {
      cleanup();
      reject(new VideoFrameSamplingError("Video metadata wait was aborted."));
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new VideoFrameSamplingError("Timed out while reading " + name + "."));
    }, 12_000);
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    video.onloadedmetadata = () => {
      cleanup();
      resolve();
    };
    video.onerror = () => {
      cleanup();
      reject(new VideoFrameSamplingError("Could not decode " + name + "."));
    };
    video.load();
  });
}

function seekVideo(video: HTMLVideoElement, sourceTimeMs: number, name: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      video.onseeked = null;
      video.onloadeddata = null;
      video.onerror = null;
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new VideoFrameSamplingError("Could not decode " + name + "."));
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new VideoFrameSamplingError("Video seek was aborted."));
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new VideoFrameSamplingError("Timed out while seeking " + name + "."));
    }, 8_000);
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    video.onseeked = finish;
    video.onerror = fail;
    if (sourceTimeMs === 0 && video.currentTime === 0) {
      if (video.readyState >= 2) {
        finish();
        return;
      }
      video.onloadeddata = finish;
    }
    try {
      video.currentTime = sourceTimeMs / 1_000;
      if (
        sourceTimeMs === 0
        && video.currentTime === 0
        && video.readyState >= 2
      ) {
        finish();
      }
    } catch {
      fail();
    }
  });
}

function waitForAnimationFrame(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new VideoFrameSamplingError("Video frame paint wait was aborted."));
      return;
    }
    let frameId = 0;
    const cleanup = () => {
      signal?.removeEventListener("abort", abort);
      if (frameId) window.cancelAnimationFrame(frameId);
    };
    const abort = () => {
      cleanup();
      reject(new VideoFrameSamplingError("Video frame paint wait was aborted."));
    };
    signal?.addEventListener("abort", abort, { once: true });
    frameId = window.requestAnimationFrame(() => {
      cleanup();
      resolve();
    });
  });
}

async function captureVideoFrames(
  source: FrameSamplingSource,
  sourceTimes: readonly number[],
  video: HTMLVideoElement,
  options?: FrameCaptureOptions,
): Promise<readonly FrameSample[]> {
  const canvas = document.createElement("canvas");
  if (options?.maxSide) {
    const scale = Math.min(1, options.maxSide / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  } else {
    canvas.width = FRAME_CAPTURE_CANVAS_SIZE;
    canvas.height = FRAME_CAPTURE_CANVAS_SIZE;
  }
  const context = canvas.getContext("2d");
  if (!context) throw new VideoFrameSamplingError("Could not create the frame-sampling canvas.");

  const probeCanvas = document.createElement("canvas");
  probeCanvas.width = FRAME_CAPTURE_PROBE_SIZE;
  probeCanvas.height = FRAME_CAPTURE_PROBE_SIZE;
  const probeContext = probeCanvas.getContext("2d");
  if (!probeContext) throw new VideoFrameSamplingError("Could not create the frame-quality probe.");

  const frames: FrameSample[] = [];
  for (const sourceTimeMs of sourceTimes) {
    options?.signal?.throwIfAborted();
    try {
      await seekVideo(video, sourceTimeMs, source.name, options?.signal);
      // Give the browser two paint cycles to publish the sought frame for Canvas reads.
      if (options?.signal) {
        await waitForAnimationFrame(options.signal);
        await waitForAnimationFrame(options.signal);
      } else {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      }
      const rect = calculateFrameContainRect(video.videoWidth, video.videoHeight, canvas.width, canvas.height);
      probeContext.drawImage(video, 0, 0, FRAME_CAPTURE_PROBE_SIZE, FRAME_CAPTURE_PROBE_SIZE);
      const probePixels = probeContext.getImageData(
        0,
        0,
        FRAME_CAPTURE_PROBE_SIZE,
        FRAME_CAPTURE_PROBE_SIZE,
      ).data;
      if (isBlackFramePixelData(probePixels)) {
        continue;
      }
      const visualSignature = createVisualFrameSignature(
        probePixels,
        FRAME_CAPTURE_PROBE_SIZE,
        FRAME_CAPTURE_PROBE_SIZE,
      );

      // CLIP resizes to a square and center-crops. Mean-color padding keeps the full
      // source visible while contributing approximately zero after CLIP normalization.
      context.fillStyle = FRAME_CAPTURE_BACKGROUND_COLOR;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(video, rect.x, rect.y, rect.width, rect.height);
      const actualSourceTimeMs = Math.round(video.currentTime * 1_000);
      if (!Number.isSafeInteger(actualSourceTimeMs) || actualSourceTimeMs < 0) continue;
      const image = canvas.toDataURL("image/jpeg", 0.8);
      if (!image) continue;
      frames.push(Object.freeze({
        assetId: requireAssetId(source.assetId),
        sourceTimeMs: actualSourceTimeMs,
        requestedTimeMs: sourceTimeMs,
        image,
        visualSignature,
      }));
    } catch {
      options?.signal?.throwIfAborted();
      // A failed seek/decode only omits that timestamp; the caller records missing
      // requested timestamps and still fails closed if a segment has no evidence.
    }
  }
  if (frames.length === 0) {
    throw new VideoFrameSamplingError("No decodable non-blank video frames were captured.");
  }
  return Object.freeze(frames);
}

export async function captureBoundedFrameSamples(
  source: FrameSamplingSource,
  detailedSampling: boolean,
): Promise<readonly FrameSample[]> {
  const assetId = requireAssetId(source.assetId);
  if (!source.sourceUrl) throw new VideoFrameSamplingError("Asset " + source.name + " has no readable source.");
  if (source.kind === "image") {
    return Object.freeze([{ assetId, sourceTimeMs: 0, image: source.sourceUrl }]);
  }

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = source.sourceUrl;
  try {
    await waitForVideoMetadata(video, source.name);
    const durationMs = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration * 1_000
      : source.assetDurationMs;
    if (durationMs === undefined) {
      throw new VideoFrameSamplingError("Asset " + source.name + " has no valid duration.");
    }
    const sourceTimes = createCoarseFrameSampleTimes(durationMs, detailedSampling);
    return await captureVideoFrames(source, sourceTimes, video);
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

type FrameCaptureOptions = { maxSide?: number; signal?: AbortSignal };

export async function captureFrameSamplesAtTimes(
  source: FrameSamplingSource,
  sourceTimes: readonly number[],
  options?: FrameCaptureOptions,
): Promise<readonly FrameSample[]> {
  const assetId = requireAssetId(source.assetId);
  if (!source.sourceUrl) throw new VideoFrameSamplingError("Asset " + source.name + " has no readable source.");
  if (
    !Array.isArray(sourceTimes)
    || sourceTimes.length === 0
    || sourceTimes.length > MAX_FRAME_CAPTURE_REQUEST
    || sourceTimes.some((timestamp) => !Number.isSafeInteger(timestamp) || timestamp < 0)
    || new Set(sourceTimes).size !== sourceTimes.length
  ) {
    throw new VideoFrameSamplingError("Explicit frame sampling requires bounded unique source timestamps.");
  }
  if (source.kind === "image") {
    if (sourceTimes.length !== 1 || sourceTimes[0] !== 0) {
      throw new VideoFrameSamplingError("Still images only support the source timestamp zero.");
    }
    return Object.freeze([{ assetId, sourceTimeMs: 0, image: source.sourceUrl }]);
  }

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = source.sourceUrl;
  try {
    options?.signal?.throwIfAborted();
    await waitForVideoMetadata(video, source.name, options?.signal);
    const durationMs = Number.isFinite(video.duration) && video.duration > 0
      ? Math.round(video.duration * 1_000)
      : source.assetDurationMs;
    if (
      durationMs === undefined
      || !Number.isSafeInteger(durationMs)
      || durationMs <= 0
      || sourceTimes.some((timestamp) => timestamp > durationMs)
    ) {
      throw new VideoFrameSamplingError("Asset " + source.name + " has an invalid sampling range.");
    }
    return await captureVideoFrames(source, sourceTimes, video, options);
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

/** Decode bounded low-resolution signatures, retaining black frames for scene-boundary evidence. */
export async function captureVisualFrameSignaturesAtTimes(
  source: FrameSamplingSource,
  sourceTimes: readonly number[],
  signal?: AbortSignal,
  onSample?: (sample: VisualFrameSample, image: string) => void,
): Promise<readonly VisualFrameSample[]> {
  const assetId = requireAssetId(source.assetId);
  if (!source.sourceUrl) throw new VideoFrameSamplingError("Asset " + source.name + " has no readable source.");
  if (
    source.kind !== "video"
    || !Array.isArray(sourceTimes)
    || sourceTimes.length === 0
    || sourceTimes.length > MAX_FRAME_CAPTURE_REQUEST
    || sourceTimes.some((timestamp) => !Number.isSafeInteger(timestamp) || timestamp < 0)
    || new Set(sourceTimes).size !== sourceTimes.length
  ) {
    throw new VideoFrameSamplingError("Visual frame sampling requires bounded unique video timestamps.");
  }
  if (signal?.aborted) throw new VideoFrameSamplingError("Visual frame sampling was aborted.");

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = source.sourceUrl;
  try {
    await waitForVideoMetadata(video, source.name, signal);
    const durationMs = Number.isFinite(video.duration) && video.duration > 0
      ? Math.round(video.duration * 1_000)
      : source.assetDurationMs;
    if (durationMs === undefined || !Number.isSafeInteger(Math.round(durationMs)) || durationMs <= 0) {
      throw new VideoFrameSamplingError("Asset " + source.name + " has no valid duration.");
    }
    if (sourceTimes.some((timestamp) => timestamp >= Math.round(durationMs))) {
      throw new VideoFrameSamplingError("Visual frame timestamp exceeds the decoded video duration.");
    }
    const canvas = document.createElement("canvas");
    canvas.width = FRAME_CAPTURE_PROBE_SIZE;
    canvas.height = FRAME_CAPTURE_PROBE_SIZE;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new VideoFrameSamplingError("Could not create the visual-signature canvas.");

    const frames: VisualFrameSample[] = [];
    for (const requestedTimeMs of sourceTimes) {
      if (signal?.aborted) throw new VideoFrameSamplingError("Visual frame sampling was aborted.");
      try {
        await seekVideo(video, requestedTimeMs, source.name, signal);
        await waitForAnimationFrame(signal);
        await waitForAnimationFrame(signal);
        context.drawImage(video, 0, 0, FRAME_CAPTURE_PROBE_SIZE, FRAME_CAPTURE_PROBE_SIZE);
        const pixels = context.getImageData(0, 0, FRAME_CAPTURE_PROBE_SIZE, FRAME_CAPTURE_PROBE_SIZE).data;
        const sourceTimeMs = Math.round(video.currentTime * 1_000);
        if (!Number.isSafeInteger(sourceTimeMs) || sourceTimeMs < 0) continue;
        const sample = Object.freeze({
          assetId,
          requestedTimeMs,
          sourceTimeMs,
          visualSignature: createVisualFrameSignature(pixels, FRAME_CAPTURE_PROBE_SIZE, FRAME_CAPTURE_PROBE_SIZE),
        });
        frames.push(sample);
        if (onSample) onSample(sample, canvas.toDataURL("image/jpeg", 0.8));
      } catch (error) {
        if (signal?.aborted) throw error;
        // Preserve successful samples in this bounded batch; omitted times become explicit coverage gaps.
      }
    }
    return Object.freeze(frames);
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}
