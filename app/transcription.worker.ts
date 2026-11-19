/// <reference lib="webworker" />

import { env, pipeline } from "@huggingface/transformers";
import whisperRevisions from "./whisper-models.json" with { type: "json" };
import { getProductionTranscriber } from "./production-asr.ts";

export const LOCAL_CLIP_UNAVAILABLE_CODE = "LOCAL_CLIP_UNAVAILABLE" as const;

export type LocalClipCapability = Readonly<
  | {
      available: false;
      code: typeof LOCAL_CLIP_UNAVAILABLE_CODE;
      delivery: "no-approved-local-model-pack";
    }
  | {
      available: true;
      delivery: "approved-local-model-pack";
      localFilesOnly: true;
    }
>;

// Public beta policy: model-weight redistribution has not been cleared and no
// approved local model pack is installed. This must never be inferred from
// network reachability or changed by probing a remote model registry.
export const LOCAL_CLIP_CAPABILITY: LocalClipCapability = Object.freeze({
  available: false,
  code: LOCAL_CLIP_UNAVAILABLE_CODE,
  delivery: "no-approved-local-model-pack",
});

// When an approved pack is added, the existing loader seam remains local-only.
// Missing files must fail closed rather than fall back to a model host.
export const LOCAL_CLIP_PIPELINE_SPEC = Object.freeze({
  task: "zero-shot-image-classification" as const,
  model: "Xenova/clip-vit-base-patch32" as const,
  options: Object.freeze({
    dtype: "q8" as const,
    device: "wasm" as const,
    local_files_only: true as const,
  }),
});

export type LocalClipAcquisition<T> =
  | Readonly<{
      status: "unavailable";
      code: typeof LOCAL_CLIP_UNAVAILABLE_CODE;
    }>
  | Readonly<{
      status: "ready";
      classifier: T;
    }>;

export async function acquireLocalClipClassifier<T>(
  createClassifier: () => T | Promise<T>,
  capability: LocalClipCapability = LOCAL_CLIP_CAPABILITY,
): Promise<LocalClipAcquisition<T>> {
  if (!capability.available) {
    return Object.freeze({
      status: "unavailable",
      code: capability.code,
    });
  }

  return Object.freeze({
    status: "ready",
    classifier: await createClassifier(),
  });
}

type TranscriptionRequest = {
  type: "transcribe";
  requestId: string;
  model: string;
  audio: Float32Array;
  prompt?: string;
  timestampRetry?: boolean;
  lyricTiming?: "word" | "phrase";
};

type ClassificationRequest = {
  type: "classify";
  requestId: string;
  image: string;
  labels: string[];
};

type TranscriptionOutput = {
  text?: string;
  chunks?: Array<{
    text?: string;
    timestamp?: [number | null, number | null];
  }>;
};

type Transcriber = ((
  input: Float32Array,
  options: Record<string, unknown>
) => Promise<TranscriptionOutput>) & {
  tokenizer?: {
    encode: (text: string) => number[];
  };
};

type Classifier = (
  input: string,
  labels: string[]
) => Promise<Array<{ label: string; score: number }>>;

const pipelines = new Map<string, Promise<unknown>>();

function getTranscriber(model: string, requestId: string) {
  if (process.env.NODE_ENV === "production") return getProductionTranscriber(model, requestId);
  let instance = pipelines.get(model);
  if (!instance) {
    if (!Object.hasOwn(whisperRevisions, model)) throw new Error("不支持此字幕识别模型。");
    const revision = whisperRevisions[model as keyof typeof whisperRevisions];
    const assetRoot = new URL("/medclip-asr/", self.location.href);
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    const wasm = env.backends.onnx.wasm;
    if (!wasm) throw new Error("当前浏览器无法使用 ONNX WebAssembly。");
    wasm.wasmPaths = new URL("runtime/", assetRoot).href;
    const localModel = `/medclip-asr/${model}/${revision}`;
    instance = (pipeline(
      "automatic-speech-recognition",
      localModel,
      {
        dtype: "q8",
        device: "wasm",
        local_files_only: true,
        progress_callback: (event: { status?: string; progress?: number }) => {
          self.postMessage({
            type: "model-progress",
            requestId,
            status: event.status,
            progress: event.progress
          });
        }
      }
    ) as Promise<unknown>).catch((error) => {
      // A rejected cached promise makes every later "retry" fail immediately.
      pipelines.delete(model);
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`无法加载本站 Whisper 资源。请检查模型及 ONNX WASM 文件是否完整：${detail}`, { cause: error });
    });
    pipelines.set(model, instance);
  }
  return instance;
}

function getClassifier(requestId: string) {
  const { model, options, task } = LOCAL_CLIP_PIPELINE_SPEC;
  let instance = pipelines.get(model);
  if (!instance) {
    instance = pipeline(
      task,
      model,
      {
        ...options,
        progress_callback: (event: { status?: string; progress?: number }) => {
          self.postMessage({
            type: "classification-progress",
            requestId,
            status: event.status,
            progress: event.progress
          });
        }
      }
    ) as Promise<unknown>;
    pipelines.set(model, instance);
  }
  return instance;
}

self.addEventListener("message", async (
  event: MessageEvent<TranscriptionRequest | ClassificationRequest>
) => {
  if (event.data.type === "transcribe") {
    const { requestId, model, audio, prompt, timestampRetry, lyricTiming } = event.data;
    let stage = "loading-model";
    try {
      const transcriber = await getTranscriber(model, requestId) as Transcriber;
      self.postMessage({ type: "running", requestId });
      stage = "recognizing";
      const options: Record<string, unknown> = {
        language: "zh",
        task: "transcribe",
        // Restore the first released recognition behavior (6f576de): ask
        // Whisper for complete phrase/segment text and its acoustic range.
        // Word chunks made the displayed Chinese text fragmented even though
        // they offered finer-grained timing.
        return_timestamps: lyricTiming === "word" ? "word" : true,
        chunk_length_s: lyricTiming === "phrase" ? 0 : timestampRetry ? 20 : 24,
        stride_length_s: lyricTiming === "phrase" ? 0 : timestampRetry ? 3 : 4,
        force_full_sequences: Boolean(timestampRetry)
      };
      const promptIds = prompt?.trim() && transcriber.tokenizer
        ? transcriber.tokenizer.encode(prompt.trim()).slice(-224)
        : [];
      if (promptIds.length) options.prompt_ids = promptIds;
      const output = await transcriber(audio, options);
      self.postMessage({ type: "complete", requestId, output });
    } catch (error) {
      self.postMessage({
        type: "error",
        requestId,
        stage,
        message: error instanceof Error ? error.message : "音频识别失败",
        stack: error instanceof Error ? error.stack : undefined
      });
    }
    return;
  }

  const { requestId, image, labels } = event.data;
  try {
    const acquisition = await acquireLocalClipClassifier(
      () => getClassifier(requestId) as Promise<Classifier>,
    );
    if (acquisition.status === "unavailable") {
      self.postMessage({
        type: "classification-unavailable",
        requestId,
        code: acquisition.code,
      });
      return;
    }
    const classifier = acquisition.classifier;
    self.postMessage({ type: "classification-running", requestId });
    const results = await classifier(image, labels);
    self.postMessage({ type: "classification-complete", requestId, results });
  } catch (error) {
    self.postMessage({
      type: "classification-error",
      requestId,
      message: error instanceof Error ? error.message : "视频画面识别失败"
    });
  }
});

export {};
