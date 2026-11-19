import assert from "node:assert/strict";
import test from "node:test";
import {
  FRAME_CAPTURE_BACKGROUND_COLOR,
  FRAME_CAPTURE_CANVAS_SIZE,
  FRAME_CAPTURE_PROBE_SIZE,
  MAX_COARSE_VIDEO_FRAME_COUNT,
  MAX_FINE_VIDEO_FRAME_COUNT,
  VideoFrameSamplingError,
  calculateFrameContainRect,
  captureBoundedFrameSamples,
  captureFrameSamplesAtTimes,
  createCoarseFrameSampleTimes,
  createFineFrameSampleTimes,
  createVisualFrameSignature,
  isBlackFramePixelData,
  type FrameSamplingSource,
} from "./editor-video-sampling.ts";

type FakeVideoConfig = Readonly<{
  width: number;
  height: number;
  durationMs?: number;
  frameRate?: number;
  blackTimes?: readonly number[];
  failedSeekTimes?: readonly number[];
  deferredSeekEvents?: boolean;
  deferredRenderFrame?: boolean;
}>;

async function withFakeVideo<T>(
  config: FakeVideoConfig,
  run: (state: {
    draws: Array<{ canvasWidth: number; args: unknown[] }>;
    fills: Array<{ canvasWidth: number; color: string; args: number[] }>;
    advanceAnimationFrame: () => boolean;
  }) => Promise<T>,
): Promise<T> {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const draws: Array<{ canvasWidth: number; args: unknown[] }> = [];
  const fills: Array<{ canvasWidth: number; color: string; args: number[] }> = [];
  const pendingAnimationFrames: FrameRequestCallback[] = [];
  const video = {
    muted: false,
    playsInline: false,
    preload: "",
    src: "",
    videoWidth: config.width,
    videoHeight: config.height,
    duration: (config.durationMs ?? 2_000) / 1_000,
    readyState: 2,
    onloadedmetadata: null as (() => void) | null,
    onloadeddata: null as (() => void) | null,
    onseeked: null as (() => void) | null,
    onerror: null as (() => void) | null,
    removeAttribute(name: string) {
      if (name === "src") {
        this.src = "";
        if (config.deferredSeekEvents) {
          this.videoWidth = 0;
          this.videoHeight = 0;
          this.readyState = 0;
          this.onerror?.();
        }
      }
    },
    load() {
      if (this.src) this.onloadedmetadata?.();
    },
  };
  let currentTime = 0;
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      const requestedTimestampMs = Math.round(value * 1_000);
      if (config.failedSeekTimes?.includes(requestedTimestampMs)) {
        currentTime = value;
        video.onerror?.();
      } else {
        currentTime = config.frameRate
          ? Math.round(value * config.frameRate) / config.frameRate
          : value;
        if (config.deferredSeekEvents) {
          globalThis.setTimeout(() => {
            if (video.src) video.onseeked?.();
          }, 0);
        } else {
          video.onseeked?.();
        }
      }
    },
  });

  const fakeDocument = {
    createElement(tag: string) {
      if (tag === "video") return video;
      const canvas = {
        width: 0,
        height: 0,
        toDataURL() {
          return "data:image/jpeg;base64,AA==";
        },
        getContext() {
          return {
            fillStyle: "",
            fillRect(...args: number[]) {
              fills.push({ canvasWidth: canvas.width, color: this.fillStyle, args });
            },
            drawImage(...args: unknown[]) {
              draws.push({ canvasWidth: canvas.width, args });
            },
            getImageData() {
              const pixels = new Uint8ClampedArray(FRAME_CAPTURE_PROBE_SIZE * FRAME_CAPTURE_PROBE_SIZE * 4);
              if (!config.blackTimes?.includes(Math.round(currentTime * 1_000))) pixels[0] = 200;
              return { data: pixels };
            },
          };
        },
      };
      return canvas;
    },
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDocument });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame(callback: FrameRequestCallback) {
        if (config.deferredRenderFrame) {
          pendingAnimationFrames.push(callback);
          return pendingAnimationFrames.length;
        }
        return globalThis.setTimeout(() => callback(0), 0) as unknown as number;
      },
    },
  });
  try {
    return await run({
      draws,
      fills,
      advanceAnimationFrame() {
        const callback = pendingAnimationFrames.shift();
        if (!callback) return false;
        callback(0);
        return true;
      },
    });
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

function videoSource(overrides: Partial<FrameSamplingSource> = {}): FrameSamplingSource {
  return {
    assetId: "asset-video",
    name: "synthetic-video",
    kind: "video",
    sourceUrl: "blob:synthetic-video",
    assetDurationMs: 2_000,
    ...overrides,
  };
}

test("detailed short-video sampling raises coverage without exceeding five coarse frames", () => {
  assert.deepEqual(createCoarseFrameSampleTimes(3_999, true), [400, 1_200, 2_000, 2_799, 3_599]);
  assert.deepEqual(createCoarseFrameSampleTimes(4_000, true), [400, 1_200, 2_000, 2_800, 3_600]);
  assert.deepEqual(createCoarseFrameSampleTimes(12_000, true), [1_200, 3_600, 6_000, 8_400, 10_800]);
  assert.equal(createCoarseFrameSampleTimes(3_999, true).length, MAX_COARSE_VIDEO_FRAME_COUNT);
});

test("very long detailed assets retain the prior five-frame schedule and bounded budget", () => {
  const samples = createCoarseFrameSampleTimes(36_000_000, true);
  assert.equal(samples.length, MAX_COARSE_VIDEO_FRAME_COUNT);
  assert.deepEqual(samples, [2_880_000, 9_000_000, 18_000_000, 27_000_000, 33_120_000]);
  assert.equal(Object.isFrozen(samples), true);
});

test("non-detailed sampling uses three distributed timestamps at every duration", () => {
  assert.deepEqual(createCoarseFrameSampleTimes(3_000, false), [450, 1_500, 2_550]);
  assert.deepEqual(createCoarseFrameSampleTimes(45_000, false), [6_750, 22_500, 38_250]);
  assert.ok(createCoarseFrameSampleTimes(45_000, false).length <= MAX_COARSE_VIDEO_FRAME_COUNT);
});

test("very short durations clamp and deduplicate timestamps inside the source", () => {
  for (const duration of [1, 30, 100, 250]) {
    const samples = createCoarseFrameSampleTimes(duration, true);
    assert.ok(samples.length > 0);
    assert.equal(new Set(samples).size, samples.length);
    assert.ok(samples.every((time) => time >= 0 && time < duration));
  }
  assert.deepEqual(createCoarseFrameSampleTimes(30, true), [3, 9, 15, 21, 27]);
  assert.deepEqual(createCoarseFrameSampleTimes(1, true), [0]);
});

test("coarse timestamps increase coverage while fine sampling stays at three frames per range", () => {
  assert.deepEqual(createFineFrameSampleTimes(1_000, 2_000), [1_200, 1_500, 1_800]);
  assert.equal(createFineFrameSampleTimes(1_000, 2_000).length, MAX_FINE_VIDEO_FRAME_COUNT);
});

test("invalid and unsafe video durations fail instead of producing fabricated timestamps", () => {
  for (const duration of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createCoarseFrameSampleTimes(duration, true), VideoFrameSamplingError);
  }
});

test("contain geometry preserves landscape, portrait, square, and 4:3 source aspect ratios", () => {
  const cases = [
    { width: 1920, height: 1080, expected: [0, 84, 384, 216] },
    { width: 1080, height: 1920, expected: [84, 0, 216, 384] },
    { width: 1000, height: 1000, expected: [0, 0, 384, 384] },
    { width: 1440, height: 1080, expected: [0, 48, 384, 288] },
  ];
  for (const item of cases) {
    const rect = calculateFrameContainRect(item.width, item.height);
    assert.deepEqual([rect.x, rect.y, rect.width, rect.height], item.expected);
    assert.ok(rect.x >= 0 && rect.y >= 0);
    assert.ok(rect.x + rect.width <= FRAME_CAPTURE_CANVAS_SIZE);
    assert.ok(rect.y + rect.height <= FRAME_CAPTURE_CANVAS_SIZE);
    assert.ok(Math.abs(rect.width / rect.height - item.width / item.height) < 1e-10);
  }
});

test("invalid frame dimensions fail closed", () => {
  for (const dimensions of [[0, 10], [10, 0], [Number.NaN, 10], [10, Number.POSITIVE_INFINITY]]) {
    assert.throws(() => calculateFrameContainRect(dimensions[0], dimensions[1]), VideoFrameSamplingError);
  }
});

test("black-frame probe skips pure black without treating dark non-black pixels as blank", () => {
  const black = new Uint8ClampedArray([0, 0, 0, 255, 1, 1, 1, 255]);
  const dark = new Uint8ClampedArray([3, 0, 0, 255]);
  assert.equal(isBlackFramePixelData(black), true);
  assert.equal(isBlackFramePixelData(dark), false);
  assert.equal(isBlackFramePixelData(new Uint8ClampedArray()), false);
});

test("captured landscape, portrait, and square frames use the padded square CLIP contract", async () => {
  for (const item of [
    { width: 1920, height: 1080, expected: [0, 84, 384, 216] },
    { width: 1080, height: 1920, expected: [84, 0, 216, 384] },
    { width: 1000, height: 1000, expected: [0, 0, 384, 384] },
  ]) {
    await withFakeVideo(item, async ({ draws, fills }) => {
      const samples = await captureFrameSamplesAtTimes(videoSource(), [500]);
      const imageDraw = draws.find((draw) => draw.canvasWidth === FRAME_CAPTURE_CANVAS_SIZE);
      const fill = fills.find((entry) => entry.canvasWidth === FRAME_CAPTURE_CANVAS_SIZE);
      assert.deepEqual(samples.map((sample) => sample.sourceTimeMs), [500]);
      assert.deepEqual(imageDraw?.args.slice(1), item.expected);
      assert.equal(fill?.color, FRAME_CAPTURE_BACKGROUND_COLOR);
      assert.deepEqual(fill?.args, [0, 0, FRAME_CAPTURE_CANVAS_SIZE, FRAME_CAPTURE_CANVAS_SIZE]);
    });
  }
});

test("a black frame is omitted and another valid source timestamp is retained", async () => {
  await withFakeVideo({ width: 1920, height: 1080, blackTimes: [500] }, async () => {
    const samples = await captureFrameSamplesAtTimes(videoSource(), [500, 900]);
    assert.deepEqual(samples.map((sample) => sample.sourceTimeMs), [900]);
  });
});

test("low-resolution visual signatures distinguish color and spatial changes while retaining black evidence", () => {
  const solid = (red: number, green: number, blue: number) => {
    const pixels = new Uint8ClampedArray(64 * 64 * 4);
    for (let index = 0; index < pixels.length; index += 4) {
      pixels[index] = red;
      pixels[index + 1] = green;
      pixels[index + 2] = blue;
      pixels[index + 3] = 255;
    }
    return createVisualFrameSignature(pixels);
  };
  const red = solid(220, 20, 20);
  const blue = solid(20, 20, 220);
  const black = solid(0, 0, 0);
  assert.equal(red.isBlack, false);
  assert.equal(black.isBlack, true);
  assert.equal(red.rgbHistogram.length, 48);
  assert.equal(red.luminanceGrid.length, 64);
  assert.equal(red.luminanceGrid.every((value) => value === red.luminanceGrid[0]), true);
  assert.equal(blue.rgbHistogram.reduce((sum, value) => sum + value, 0), 3);
});

test("spatial RGB grid distinguishes layouts with the same global color histogram", () => {
  const makeLayout = (orientation: "horizontal" | "vertical") => {
    const pixels = new Uint8ClampedArray(64 * 64 * 4);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        const firstColor = orientation === "horizontal" ? y < 32 : x < 32;
        const color = firstColor ? [42, 88, 126] : [94, 126, 154];
        const offset = (y * 64 + x) * 4;
        pixels[offset] = color[0];
        pixels[offset + 1] = color[1];
        pixels[offset + 2] = color[2];
        pixels[offset + 3] = 255;
      }
    }
    return createVisualFrameSignature(pixels);
  };
  const horizontal = makeLayout("horizontal");
  const vertical = makeLayout("vertical");
  assert.deepEqual(horizontal.rgbHistogram, vertical.rgbHistogram);
  assert.notDeepEqual(horizontal.rgbSpatialGrid, vertical.rgbSpatialGrid);
  assert.equal(horizontal.rgbSpatialGrid.length, 192);
});

test("all-black input fails with a typed capture error instead of producing CLIP evidence", async () => {
  await withFakeVideo({ width: 1920, height: 1080, blackTimes: [500] }, async () => {
    await assert.rejects(
      () => captureFrameSamplesAtTimes(videoSource(), [500]),
      VideoFrameSamplingError,
    );
  });
});

test("failed seeks are omitted while later timestamps preserve their requested source times", async () => {
  await withFakeVideo({ width: 1920, height: 1080, failedSeekTimes: [100] }, async () => {
    const samples = await captureFrameSamplesAtTimes(videoSource(), [100, 700]);
    assert.deepEqual(samples.map((sample) => sample.sourceTimeMs), [700]);
  });
});

test("source timestamps follow the post-seek media position across 24 and 30 fps", async () => {
  for (const frameRate of [24, 30]) {
    await withFakeVideo({ width: 1920, height: 1080, frameRate }, async () => {
      const samples = await captureFrameSamplesAtTimes(videoSource(), [100, 200]);
      assert.deepEqual(samples.map((sample) => sample.requestedTimeMs), [100, 200]);
      assert.ok(samples.every((sample) => Number.isSafeInteger(sample.sourceTimeMs)));
      if (frameRate === 24) assert.deepEqual(samples.map((sample) => sample.sourceTimeMs), [83, 208]);
      if (frameRate === 30) assert.deepEqual(samples.map((sample) => sample.sourceTimeMs), [100, 200]);
    });
  }
});
test("a one-millisecond clip can safely sample its zero timestamp without hanging on seeked", async () => {
  await withFakeVideo({ width: 1920, height: 1080, durationMs: 1 }, async () => {
    const samples = await captureFrameSamplesAtTimes(videoSource({ assetDurationMs: 1 }), [0]);
    assert.deepEqual(samples.map((sample) => sample.sourceTimeMs), [0]);
  });
});
test("explicit timestamp sampling keeps the video source until an asynchronous seek finishes", async () => {
  await withFakeVideo({
    width: 640,
    height: 360,
    durationMs: 2_000,
    deferredSeekEvents: true,
  }, async ({ draws }) => {
    const samples = await captureFrameSamplesAtTimes(videoSource(), [500]);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].requestedTimeMs, 500);
    assert.equal(samples[0].sourceTimeMs, 500);
    assert.ok(draws.some((draw) => draw.canvasWidth === FRAME_CAPTURE_CANVAS_SIZE));
  });
});

test("bounded sampling keeps the video source until asynchronous seeks and JPEG capture finish", async () => {
  await withFakeVideo({
    width: 640,
    height: 360,
    durationMs: 2_000,
    deferredSeekEvents: true,
  }, async ({ draws }) => {
    const samples = await captureBoundedFrameSamples(videoSource(), true);
    assert.deepEqual(samples.map((sample) => sample.requestedTimeMs), [200, 600, 1_000, 1_400, 1_800]);
    assert.ok(draws.filter((draw) => draw.canvasWidth === FRAME_CAPTURE_CANVAS_SIZE).length === 5);
  });
});


test("Canvas reads wait for a browser render frame after seeked", async () => {
  await withFakeVideo({
    width: 640,
    height: 360,
    deferredRenderFrame: true,
  }, async ({ draws, advanceAnimationFrame }) => {
    const capture = captureFrameSamplesAtTimes(videoSource(), [500]);
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
    assert.equal(draws.length, 0);
    assert.equal(advanceAnimationFrame(), true);
    await Promise.resolve();
    assert.equal(draws.length, 0);
    assert.equal(advanceAnimationFrame(), true);
    const samples = await capture;
    assert.equal(samples.length, 1);
    assert.equal(samples[0].sourceTimeMs, 500);
    assert.ok(draws.some((draw) => draw.canvasWidth === FRAME_CAPTURE_PROBE_SIZE));
    assert.ok(draws.some((draw) => draw.canvasWidth === FRAME_CAPTURE_CANVAS_SIZE));
  });
});
