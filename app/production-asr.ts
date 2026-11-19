/// <reference lib="webworker" />
// Preserve the published, hash-verified model delivery path for Netlify.
import { env, pipeline } from "@huggingface/transformers";
import whisperRevisions from "./whisper-models.json" with { type: "json" };
import {
  createHuggingFaceWhisperAssetRoutes,
  createModelScopePreviewAssets,
  createIntegrityCheckingFetch,
  HF_PUBLIC_MODEL_HOST,
  HF_PUBLIC_MODEL_PATH_TEMPLATE,
  HF_TRANSFORMERS_RUNTIME_BASE,
  isHuggingFaceAsrPreviewEnabled,
  ONNX_RUNTIME_ASSET_DIRECTORY,
  resolveMedclipAssetBase,
  verifyRuntimeModule,
} from "./medclip-assets.ts";


const pipelines = new Map<string, Promise<unknown>>();
let integrityConfigurationKey: string | null = null;
let integrityOriginalFetch: typeof fetch | null = null;
let integrityFetch: typeof fetch | null = null;

function configureIntegrityFetch(assetBase: URL, routes: ReturnType<typeof createHuggingFaceWhisperAssetRoutes>, rejectUnmappedRequests: boolean) {
  const key = [assetBase.href, String(rejectUnmappedRequests), ...routes.map((route) => route.requestBase + "=>" + route.manifestPrefix)].join("|");
  if (integrityConfigurationKey && integrityConfigurationKey !== key) throw new Error("同一识别 Worker 不允许切换资源映射。");
  if (integrityFetch) return { fetch: integrityFetch, restore() {} };
  const original = globalThis.fetch.bind(globalThis);
  const checked = createIntegrityCheckingFetch(original, assetBase, undefined, { routes, rejectUnmappedRequests });
  globalThis.fetch = checked;
  integrityConfigurationKey = key;
  integrityOriginalFetch = original;
  integrityFetch = checked;
  return { fetch: checked, restore() {
    if (globalThis.fetch === checked && integrityOriginalFetch) globalThis.fetch = integrityOriginalFetch;
    integrityConfigurationKey = null; integrityOriginalFetch = null; integrityFetch = null;
  } };
}
export function getProductionTranscriber(model: string, requestId: string) {
  let instance = pipelines.get(model);
  if (!instance) {
    if (!Object.hasOwn(whisperRevisions, model)) throw new Error("不支持此字幕识别模型。");
    const revision = whisperRevisions[model as keyof typeof whisperRevisions];
    const usePublicHfAssets = isHuggingFaceAsrPreviewEnabled(process.env.NEXT_PUBLIC_MEDCLIP_ASR_RESOURCE_MODE, process.env.NEXT_PUBLIC_MEDCLIP_NETLIFY_CONTEXT);
    const deployContext = process.env.NEXT_PUBLIC_MEDCLIP_NETLIFY_CONTEXT;
    const useModelScope = process.env.NEXT_PUBLIC_MEDCLIP_ASR_RESOURCE_MODE === "modelscope-public" &&
      (deployContext === "deploy-preview" || deployContext === "production");
    const modelScope = useModelScope ? createModelScopePreviewAssets(
      process.env.NEXT_PUBLIC_MEDCLIP_MODELSCOPE_REPO,
      process.env.NEXT_PUBLIC_MEDCLIP_MODELSCOPE_COMMIT,
      self.location.href
    ) : undefined;
    const assetBase = usePublicHfAssets || modelScope ? new URL("/", self.location.href) : resolveMedclipAssetBase(process.env.NEXT_PUBLIC_MEDCLIP_ASSET_BASE_URL, self.location.href, process.env.NODE_ENV === "production");
    const runtimeRoot = usePublicHfAssets ? new URL(HF_TRANSFORMERS_RUNTIME_BASE) : new URL(ONNX_RUNTIME_ASSET_DIRECTORY, new URL("medclip-asr/", assetBase));
    const runtimeModuleUrl = modelScope?.mjsUrl ?? new URL("ort-wasm-simd-threaded.jsep.mjs", runtimeRoot).href;
    const routes = modelScope?.routes ?? (usePublicHfAssets ? createHuggingFaceWhisperAssetRoutes(whisperRevisions) : []);

    // Transformers.js 3.8.1 only applies localModelPath to repository-style
    // model IDs. Keep the canonical model ID and route its pinned revision to
    // the explicitly configured asset host instead of passing a synthetic
    // multi-segment path that is treated as a missing local filesystem file.
    env.allowRemoteModels = true;
    env.allowLocalModels = !modelScope;
    // Disable Transformers CacheStorage so every resource passes through the
    // SHA-256 verifier. The browser HTTP cache remains available for immutable URLs.
    env.useBrowserCache = false;
    env.useFSCache = false;
    env.useCustomCache = false;

    const wasm = env.backends.onnx.wasm;
    if (!wasm) throw new Error("当前浏览器无法使用 ONNX WebAssembly。");
    wasm.wasmPaths = modelScope ? { mjs: modelScope.mjsUrl, wasm: modelScope.wasmUrl } : runtimeRoot.href;
    wasm.numThreads = 1;

    // These are the only remote endpoints Transformers is allowed to use.
    // Do not use the default Hugging Face host or a floating `main` revision.
    if (usePublicHfAssets) {
      env.remoteHost = HF_PUBLIC_MODEL_HOST;
      env.remotePathTemplate = HF_PUBLIC_MODEL_PATH_TEMPLATE;
    } else {
      env.remoteHost = modelScope?.modelBase.href ?? assetBase.href;
      env.remotePathTemplate = "medclip-asr/{model}/{revision}/";
    }
    const integrity = configureIntegrityFetch(assetBase, routes, true);

    instance = (async () => {
      await verifyRuntimeModule(integrity.fetch, runtimeModuleUrl);
      return await pipeline(
        "automatic-speech-recognition",
        model,
        {
          revision,
          dtype: "q8",
          device: "wasm",
          progress_callback: (event: { status?: string; progress?: number }) => {
            self.postMessage({
              type: "model-progress",
              requestId,
              status: event.status,
              progress: event.progress,
            });
          },
        },
      ) as unknown;
    })().catch((error) => {
      // A rejected cached promise makes every later retry fail immediately.
      pipelines.delete(model);
      integrity.restore();
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        "无法加载或校验配置的 MedClip Whisper/ONNX 资源。请检查资源基址、CORS、MIME 和固定 SHA-256；不会回退到公共 CDN。 " +
          detail,
        { cause: error },
      );
    });
    pipelines.set(model, instance);
  }
  return instance;
}
