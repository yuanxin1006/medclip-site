export const FRAME_VISION_TASK = "editor.video_frame_understanding";
export const FRAME_VISION_CONSENT = "doubao-visual-semantics-v2";
export const FRAME_VISION_MAX_REQUEST_BYTES = 512 * 1024;
export const FRAME_VISION_MAX_JPEG_BYTES = 150 * 1024;
export const FRAME_VISION_MAX_SIDE = 640;
export const JPEG_DATA_PREFIX = "data:image/jpeg;base64,";
export const FRAME_VISION_TIMEOUT_MS = 25_000;

export type VisionFrame = Readonly<{
  frameId: string;
  sourceAssetId: string;
  sourceSampleTimeMs: number;
  image: string;
}>;

export type FrameVisionRequest = {
  task: typeof FRAME_VISION_TASK;
  provider: "doubao";
  input: {
    frames: readonly VisionFrame[];
    targets?: readonly string[];
    sourceAssetDigest?: string;
    consent: { policy: typeof FRAME_VISION_CONSENT; accepted: true; requestId: string; frameIds: readonly string[] };
  };
};

export type FrameObservation = Readonly<{
  frameId: string;
  description: string;
  uncertainty: string;
}>;

export type FrameObservationSource = "LIVE_UPSTREAM" | "MOCK_FIXTURE";
export type StoredFrameObservation = FrameObservation & Readonly<{ sourceSampleTimeMs: number; imageSha256: string }>;
export type FrameObservationRecord = Readonly<{
  requestId: string;
  sourceAssetId: string;
  sourceAssetDigest: string | null;
  source: FrameObservationSource;
  provider: "doubao";
  model: "doubao-seed-2-1-lite-260915";
  bindingSha256: string;
  respondedAt: string;
  responseIdSha256: string | null;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
  observations: readonly StoredFrameObservation[];
}>;

export async function frameVisionSha256(bytes: BufferSource): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function frameImageSha256(image: string): Promise<string> {
  return frameVisionSha256(Uint8Array.from(atob(image.slice(JPEG_DATA_PREFIX.length)), (byte) => byte.charCodeAt(0)));
}

export function frameBindingSha256(frames: readonly VisionFrame[], sourceAssetDigest?: string): Promise<string> {
  const rows = frames.map((frame) => [frame.frameId, frame.sourceAssetId, frame.sourceSampleTimeMs, frame.image]);
  return frameVisionSha256(new TextEncoder().encode(JSON.stringify(sourceAssetDigest ? ["medclip-asset-frames-v2", sourceAssetDigest, rows] : rows)));
}

export function hasExactFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value as object).length === fields.length
    && fields.every((key) => Object.hasOwn(value as object, key));
}

export function parseFrameObservations(value: unknown, frameIds: readonly string[]): readonly FrameObservation[] | null {
  if (!hasExactFields(value, ["observations"]) || !Array.isArray(value.observations)
    || value.observations.length !== frameIds.length) return null;
  const found = new Map<string, FrameObservation>();
  const validText = (text: unknown, max: number): text is string => typeof text === "string"
    && text.length <= max && text.trim().length > 0
    && !/[\u0000-\u001f\u007f]|data:|https?:\/\/|\b\d{1,2}:\d{2}\b|\d+\s*(?:ms\b|毫秒|秒)/iu.test(text);
  for (const row of value.observations) {
    if (!hasExactFields(row, ["frameId", "description", "uncertainty"]) || typeof row.frameId !== "string"
      || !frameIds.includes(row.frameId) || found.has(row.frameId) || !validText(row.description, 240)
      || !validText(row.uncertainty, 120)) return null;
    found.set(row.frameId, { frameId: row.frameId, description: row.description.trim(), uncertainty: row.uncertainty.trim() });
  }
  return frameIds.map((id) => found.get(id)!);
}

export function parseFrameObservationRecord(value: unknown, assetId?: string): FrameObservationRecord | null {
  if (!hasExactFields(value, ["requestId", "sourceAssetId", "sourceAssetDigest", "source", "provider", "model", "bindingSha256", "respondedAt",
    "responseIdSha256", "usage", "observations"]) || typeof value.sourceAssetId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.sourceAssetId)
    || (assetId !== undefined && value.sourceAssetId !== assetId) || value.provider !== "doubao"
    || value.model !== "doubao-seed-2-1-lite-260915" || value.source !== "LIVE_UPSTREAM" && value.source !== "MOCK_FIXTURE"
    || typeof value.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(value.requestId)
    || typeof value.respondedAt !== "string" || !Number.isFinite(Date.parse(value.respondedAt))
    || typeof value.bindingSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.bindingSha256)
    || typeof value.sourceAssetDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.sourceAssetDigest)
    || !Array.isArray(value.observations) || value.observations.length !== 2) return null;
  const rows = value.observations;
  if (rows.some((row) => !hasExactFields(row, ["frameId", "description", "uncertainty", "sourceSampleTimeMs", "imageSha256"])
    || typeof row.sourceSampleTimeMs !== "number" || !Number.isSafeInteger(row.sourceSampleTimeMs) || row.sourceSampleTimeMs < 0
    || typeof row.imageSha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.imageSha256))
    || rows[0].sourceSampleTimeMs >= rows[1].sourceSampleTimeMs || rows[0].frameId === rows[1].frameId) return null;
  return parseFrameObservations({ observations: rows.map(({ frameId, description, uncertainty }) => ({ frameId, description, uncertainty })) },
    rows.map(({ frameId }) => frameId)) ? value as FrameObservationRecord : null;
}

export function frameObservationSourceLabel(source: FrameObservationSource): string {
  return source === "LIVE_UPSTREAM" ? "真实上游 · 豆包" : "模拟测试 · 豆包";
}
