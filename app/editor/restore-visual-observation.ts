import { getSupabaseBrowserClient } from "../../lib/supabase/client";
import { FRAME_VISION_MAX_SIDE, frameBindingSha256, frameImageSha256, frameVisionSha256,
  parseFrameObservationRecord, type FrameObservationRecord } from "../../supabase/functions/_shared/ai-tasks/frame-vision-contract";
import { captureFrameSamplesAtTimes } from "../editor-video-sampling";

export async function digestSourceFile(file: File, signal: AbortSignal) {
  const chunkSize = 8 * 1024 * 1024;
  const chunks: string[] = [];
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    signal.throwIfAborted();
    chunks.push(await frameVisionSha256(await file.slice(offset, offset + chunkSize).arrayBuffer()));
  }
  signal.throwIfAborted();
  return frameVisionSha256(new TextEncoder().encode(JSON.stringify(["medclip-file-v1", file.size, chunks])));
}

export async function restoreVisualObservation(input: { ownerUserId: string; assetId: string; sourceUrl: string; durationMs: number;
  digest: string; signal: AbortSignal; realOnly?: boolean }): Promise<{ record: FrameObservationRecord; images: string[] } | null> {
  const { ownerUserId, assetId, sourceUrl, durationMs, digest, signal } = input;
  const client = getSupabaseBrowserClient();
  const find = (source: "LIVE_UPSTREAM" | "MOCK_FIXTURE") => client.from("medclip_frame_observations")
    .select("record").eq("user_id", ownerUserId).eq("record->>sourceAssetDigest", digest)
    .eq("record->>source", source).order("saved_at", { ascending: false }).order("request_id").limit(1).abortSignal(signal).maybeSingle();
  let { data, error } = await find("LIVE_UPSTREAM");
  if (!data && !error && !input.realOnly) ({ data, error } = await find("MOCK_FIXTURE"));
  if (error) throw error;
  signal.throwIfAborted();
  const record = parseFrameObservationRecord(data?.record);
  if (!record || digest !== record.sourceAssetDigest || (input.realOnly && record.source !== "LIVE_UPSTREAM")) return null;
  const samples = await captureFrameSamplesAtTimes({ assetId, sourceUrl, name: "本地视频", kind: "video", assetDurationMs: durationMs },
    record.observations.map((row) => row.sourceSampleTimeMs), { maxSide: FRAME_VISION_MAX_SIDE, signal });
  const matches = samples.length === record.observations.length && (await Promise.all(samples.map(async (sample, i) =>
    sample.sourceTimeMs === record.observations[i].sourceSampleTimeMs && await frameImageSha256(sample.image) === record.observations[i].imageSha256))).every(Boolean);
  const historicalFrames = samples.map((sample, i) => ({ frameId: record.observations[i].frameId,
    sourceAssetId: record.sourceAssetId, sourceSampleTimeMs: sample.sourceTimeMs, image: sample.image }));
  if (!matches || await frameBindingSha256(historicalFrames, digest) !== record.bindingSha256) {
    throw new Error("当前素材与已保存的取样不匹配，未恢复观察。");
  }
  signal.throwIfAborted();
  return { record, images: samples.map((sample) => sample.image) };
}
