"use client";

import { useEffect, useRef, useState } from "react";
import { AITaskClientError, runFrameVisionTask } from "../../lib/ai/tasks";
import { getSupabaseBrowserClient } from "../../lib/supabase/client";
import { useAuth } from "../../components/auth/AuthProvider";
import {
  FRAME_VISION_CONSENT, FRAME_VISION_MAX_JPEG_BYTES, FRAME_VISION_MAX_SIDE, FRAME_VISION_TASK,
  FRAME_VISION_TIMEOUT_MS, JPEG_DATA_PREFIX, parseFrameObservations,
  frameBindingSha256, frameObservationSourceLabel, parseFrameObservationRecord,
  type FrameObservation, type FrameObservationRecord, type FrameObservationSource, type VisionFrame,
} from "../../supabase/functions/_shared/ai-tasks/frame-vision-contract.ts";
import { captureFrameSamplesAtTimes } from "../editor-video-sampling";
import { digestSourceFile, restoreVisualObservation } from "./restore-visual-observation";

export type FrameVisionEvidence = { assetId: string; sourceUrl: string; ownerUserId?: string; source?: FrameObservationSource; requestId?: string; sourceAssetDigest?: string | null; observations: readonly (FrameObservation & {
  sourceSampleTimeMs: number;
  previewImage?: string;
})[] };

type Preview = { requestId: string; frames: readonly VisionFrame[]; sourceAssetDigest: string };
type VisionStatus = "IDLE" | "PREPARING" | "PREVIEW" | "SUBMITTED" | "FINISHED" | "FAILED" | "TIMEOUT" | "STOPPED_WAITING";
const FRAME_SEND_NOTICE = "将把上面两张关键帧发送给第三方 AI 服务豆包，用于生成画面描述。调用可能消耗你的 BYOK 余额或产生费用。提交后停止等待，不能保证撤回已提交的请求或避免费用。";
const UNKNOWN_BILLING = "豆包的处理及计费状态未确认。";
const LOCAL_EDITOR = "http://127.0.0.1:39120";
const LOCAL_SUPABASE = "http://127.0.0.1:39121";
const PRODUCTION_PREVIEW_ONLY = process.env.NODE_ENV === "production";

export function FrameVisionPanel({ assetId, sourceUrl, sourceFile, durationMs, onEvidence }: {
  assetId: string;
  sourceUrl: string;
  sourceFile: File;
  durationMs: number;
  onEvidence: (value: FrameVisionEvidence | null) => void;
}) {
  const { user } = useAuth();
  const userId = user?.id;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [consent, setConsent] = useState(false);
  const [status, setStatus] = useState<VisionStatus>("IDLE");
  const [message, setMessage] = useState("");
  const [restoreMessage, setRestoreMessage] = useState("");
  const [observations, setObservations] = useState<readonly FrameObservation[]>([]);
  const [record, setRecord] = useState<FrameObservationRecord | null>(null);
  const [sampleTimes, setSampleTimes] = useState(["", ""]);
  const operation = useRef<AbortController | null>(null);
  const restoreOperation = useRef<AbortController | null>(null);
  const busy = status === "PREPARING" || status === "SUBMITTED";

  useEffect(() => () => operation.current?.abort(), []);


  useEffect(() => {
    const ownerUserId = userId;
    if (!ownerUserId || process.env.NEXT_PUBLIC_SUPABASE_URL !== LOCAL_SUPABASE) return;
    const controller = new AbortController();
    restoreOperation.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]);
    async function restore(ownerUserId: string) {
      try {
        const digest = await digestSourceFile(sourceFile, signal);
        const saved = await restoreVisualObservation({ ownerUserId, assetId, sourceUrl, durationMs, digest, signal });
        if (signal.aborted) return;
        if (!saved) { setRestoreMessage("未找到与当前视频内容匹配的有效观察。"); return; }
        const { record: restored, images } = saved;
        setRecord(restored);
        setRestoreMessage("已恢复已保存的关键帧观察。");
        onEvidence({ assetId, sourceUrl, ownerUserId, source: restored.source, requestId: restored.requestId, sourceAssetDigest: restored.sourceAssetDigest,
          observations: restored.observations.map((row, index) => ({ ...row, previewImage: images[index] })) });
      } catch {
        if (!controller.signal.aborted) setRestoreMessage("暂时无法恢复已保存的关键帧观察。");
      }
    }
    void restore(ownerUserId);
    return () => controller.abort();
  }, [assetId, sourceUrl, sourceFile, durationMs, userId, onEvidence]);

  async function prepare() {
    if (operation.current) return;
    const times = sampleTimes.map((time, i) => time === "" ? Math.floor(durationMs * (i === 0 ? 0.25 : 0.75)) : Number(time));
    if (!times.every((time) => Number.isSafeInteger(time) && time >= 0 && time < durationMs) || times[0] >= times[1]) {
      setMessage("请填写两个递增且位于视频范围内的整数毫秒时刻。");
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    setStatus("PREPARING");
    setPreview(null);
    setConsent(false);
    setMessage("");
    setObservations([]);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
      const [samples, sourceAssetDigest] = await Promise.all([captureFrameSamplesAtTimes(
        { assetId, sourceUrl, name: "本地视频", kind: "video", assetDurationMs: durationMs },
        times,
        { maxSide: FRAME_VISION_MAX_SIDE, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) },
      ), digestSourceFile(sourceFile, signal)]);
      if (samples.length !== 2 || samples[0].sourceTimeMs >= samples[1].sourceTimeMs || samples.some(({image}) =>
        !image.startsWith(JPEG_DATA_PREFIX) || image.length > JPEG_DATA_PREFIX.length + 4 * FRAME_VISION_MAX_JPEG_BYTES / 3)) {
        throw new Error("Could not prepare two distinct bounded JPEG frames.");
      }
      if (!controller.signal.aborted) {
        setPreview({ requestId: crypto.randomUUID(), sourceAssetDigest, frames: samples.map((sample) => ({
          frameId: crypto.randomUUID(), sourceAssetId: assetId, sourceSampleTimeMs: sample.sourceTimeMs, image: sample.image,
        })) });
        setStatus("PREVIEW");
      }
    } catch {
      if (!controller.signal.aborted) {
        setStatus("IDLE");
        setMessage("无法提取两张可用的 JPEG。请检查视频格式和长度，或选择其他素材。");
      }
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  }

  async function send() {
    if (PRODUCTION_PREVIEW_ONLY) { setMessage("正式环境仅支持关键帧本地预览，暂未开放发送画面。请手动核对镜头后剪辑。"); return; }
    if (status !== "PREVIEW" || !preview || !consent || operation.current) return;
    const controller = new AbortController();
    restoreOperation.current?.abort();
    const timeout = AbortSignal.timeout(FRAME_VISION_TIMEOUT_MS + 5_000);
    operation.current = controller;
    setStatus("SUBMITTED");
    setConsent(false);
    setMessage("");
    const ids = preview.frames.map((frame) => frame.frameId);
    try {
      const result = await runFrameVisionTask({
        task: FRAME_VISION_TASK, provider: "doubao", input: { frames: preview.frames, sourceAssetDigest: preview.sourceAssetDigest, consent: {
          policy: FRAME_VISION_CONSENT, accepted: true, requestId: preview.requestId, frameIds: ids,
        } },
      }, AbortSignal.any([controller.signal, timeout]));
      if (operation.current !== controller || controller.signal.aborted) return;
      timeout.throwIfAborted();
      const rows = result.task === FRAME_VISION_TASK && result.provider === "doubao" && result.result.capability === "VISION"
        ? parseFrameObservations(result.result.data, ids) : null;
      if (!rows) {
        setStatus("FAILED");
        setMessage(`豆包结果与当前预览不匹配。${UNKNOWN_BILLING}`);
        return;
      }
      const saved = parseFrameObservationRecord(result.metadata?.frameObservationRecord, assetId);
      if (process.env.NEXT_PUBLIC_SUPABASE_URL === LOCAL_SUPABASE && (!saved || !userId
        || saved.requestId !== preview.requestId || saved.sourceAssetDigest !== preview.sourceAssetDigest
        || saved.bindingSha256 !== await frameBindingSha256(preview.frames, preview.sourceAssetDigest)
        || saved.observations.some((row, i) => row.frameId !== ids[i] || row.sourceSampleTimeMs !== preview.frames[i].sourceSampleTimeMs))) {
        throw new AITaskClientError("OBSERVATION_PERSISTENCE_FAILED", "未确认两帧观察已保存。请勿重发此请求。");
      }
      if (operation.current !== controller || controller.signal.aborted) return;
      setObservations(rows);
      setRecord(saved);
      setRestoreMessage("");
      onEvidence({ assetId, sourceUrl, ownerUserId: userId, source: saved?.source, requestId: saved?.requestId, sourceAssetDigest: saved?.sourceAssetDigest, observations: saved?.observations.map((row, index) => ({ ...row, previewImage: preview.frames[index].image })) ?? rows.map((row, index) => ({
        ...row, sourceSampleTimeMs: preview.frames[index].sourceSampleTimeMs,
      })) });
      setStatus("FINISHED");
      setMessage("已收到两张关键帧的描述。本次费用未核对。");
    } catch (error) {
      if (operation.current !== controller) return;
      if (timeout.aborted) {
        setStatus("TIMEOUT");
        setMessage(`浏览器等待超时。${UNKNOWN_BILLING}`);
      } else if (error instanceof AITaskClientError && error.code === "PROVIDER_TIMEOUT") {
        setStatus("TIMEOUT");
        setMessage(`服务端等待豆包响应超时，已停止等待。${UNKNOWN_BILLING}`);
      } else {
        setStatus("FAILED");
        const detail = error instanceof AITaskClientError ? error.message : "暂时无法获取两帧描述。";
        setMessage(`${detail}${UNKNOWN_BILLING}`);
      }
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  }

  async function preflightPreview() {
    if (status !== "PREVIEW" || !preview || operation.current || window.location.origin !== LOCAL_EDITOR
      || process.env.NEXT_PUBLIC_SUPABASE_URL !== LOCAL_SUPABASE) return;
    if (!sourceUrl.startsWith(`blob:${LOCAL_EDITOR}/`) || preview.frames.length !== 2
      || preview.frames.some((frame) => frame.sourceAssetId !== assetId || frame.sourceSampleTimeMs >= durationMs)) {
      setMessage("当前预览与本地素材或采样范围不一致。");
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    setMessage("正在本机校验当前预览…");
    try {
      const { data, error } = await getSupabaseBrowserClient().functions.invoke("preview-preflight", {
        body: { task: FRAME_VISION_TASK, requestId: preview.requestId, frames: preview.frames,
          sourceAssetDigest: preview.sourceAssetDigest },
        signal,
      });
      signal.throwIfAborted();
      if (operation.current !== controller) return;
      if (error || data?.ok !== true || data.status !== "PREFLIGHT_BOUND" || data.requestId !== preview.requestId) {
        setMessage("本地预检未通过。请保留当前页面和编号。");
        return;
      }
      setMessage("本地预检通过。请保留当前预览，暂勿发送。");
    } catch {
      if (operation.current === controller && !controller.signal.aborted) {
        setMessage("本地预检未完成。请保留当前页面和编号。");
      }
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  }

  function cancelLocalPreview() {
    if (status !== "PREVIEW" && status !== "PREPARING") return;
    if (status === "PREVIEW" && operation.current) return;
    operation.current?.abort();
    operation.current = null;
    setStatus("IDLE");
    setPreview(null);
    setConsent(false);
    setMessage("已取消本地预览，未发送关键帧。");
  }

  function stopWaiting() {
    if (status !== "SUBMITTED" || !operation.current) return;
    const controller = operation.current;
    operation.current = null;
    controller.abort();
    setStatus("STOPPED_WAITING");
    setMessage("已停止在浏览器等待。请求仍可能发送或继续处理，也可能产生费用。");
  }

  return <section aria-label="视频画面理解" className="vision-frame-panel" data-vision-status={status}>
    <p>分析服务：豆包</p>
    <p>描述两张取样画面，供剪辑审核参考。取样时间来自本地播放器。</p>
    {PRODUCTION_PREVIEW_ONLY && <p role="status">正式环境仅支持关键帧本地预览，暂未开放发送画面。请手动核对镜头后剪辑。</p>}
    {process.env.NEXT_PUBLIC_SUPABASE_URL === LOCAL_SUPABASE && <details>
      <summary>选择采样时刻</summary>
      {sampleTimes.map((time, i) => <label key={i}>第 {i + 1} 帧采样时刻（ms）
        <input type="number" min={0} max={Math.max(0, durationMs - 1)} step={1} value={time}
          placeholder={String(Math.floor(durationMs * (i === 0 ? 0.25 : 0.75)))} disabled={busy}
          onChange={(event) => setSampleTimes((current) => current.map((value, j) => j === i ? event.target.value : value))} />
      </label>)}
    </details>}
    <button className="flow-primary" type="button" disabled={busy} onClick={() => void prepare()}>本地提取两张关键帧</button>
    {preview && <>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        {preview.frames.map((frame, index) => <figure key={frame.frameId} style={{ margin: 0, maxWidth: 240 }}>
          <img alt={`关键帧 ${index + 1}`} src={frame.image} width={200} style={{ maxWidth: "100%" }} />
          <figcaption>源视频采样时间 {frame.sourceSampleTimeMs} ms</figcaption>
          {observations[index] && <p>{observations[index].description}。不确定性：{observations[index].uncertainty}</p>}
        </figure>)}
      </div>
      {status === "PREVIEW" && <>
        <p id="frame-vision-send-notice">{FRAME_SEND_NOTICE}</p>
        <label><input type="checkbox" checked={consent} aria-describedby="frame-vision-send-notice"
          onChange={(event) => setConsent(event.target.checked)} />我已了解发送和费用说明，同意本次将上面两张画面发送给豆包。</label>
        <button className="flow-primary" type="button" disabled={PRODUCTION_PREVIEW_ONLY || !consent || busy} onClick={() => void send()}>发送这两张关键帧</button>
        <details><summary>本次请求编号</summary><code>{preview.requestId}</code></details>
        {process.env.NEXT_PUBLIC_SUPABASE_URL === LOCAL_SUPABASE &&
          <button className="flow-secondary" type="button" onClick={() => void preflightPreview()}>校验当前预览</button>}
      </>}
    </>}
    {(status === "PREVIEW" || status === "PREPARING") && <button className="flow-secondary" type="button" onClick={cancelLocalPreview}>取消本地预览</button>}
    {status === "PREPARING" && <p role="status">正在本地提取画面…</p>}
    {status === "SUBMITTED" && <>
      <p role="status">已提交发送，正在等待结果。停止等待后，请求仍可能发送或继续处理，也可能产生费用。</p>
      <button className="flow-secondary" type="button" onClick={stopWaiting}>停止等待结果</button>
    </>}
    {record && <details><summary>{frameObservationSourceLabel(record.source)} · 已保存观察</summary>
      <p>观察请求编号 <span>{record.requestId}</span></p>
      {preview?.requestId !== record.requestId && record.observations.map((row) => <p key={row.frameId}>源视频采样时间 {row.sourceSampleTimeMs} ms · {row.description} · 不确定性：{row.uncertainty}</p>)}
    </details>}
    {restoreMessage && <p role="status">{restoreMessage}</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}
