
export const OUTPUT_ASPECT_RATIOS = ["16:9", "9:16", "1:1"] as const;
export type OutputAspectRatio = typeof OUTPUT_ASPECT_RATIOS[number];

export function isOutputAspectRatio(value: unknown): value is OutputAspectRatio {
  return OUTPUT_ASPECT_RATIOS.some((ratio) => ratio === value);
}

export function outputCanvasSize(ratio: string) {
  return ratio === "9:16" ? { width: 1080, height: 1920 }
    : ratio === "1:1" ? { width: 1080, height: 1080 }
      : { width: 1920, height: 1080 };
}
