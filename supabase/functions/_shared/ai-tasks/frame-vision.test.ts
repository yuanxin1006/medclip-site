import { strict as assert } from "node:assert";
import { test } from "node:test";
import { encode } from "jpeg-js";
import { encryptCredential, encodeEncryptionKeyForTest } from "../ai-credentials/crypto.ts";
import { FRAME_VISION_CONSENT, FRAME_VISION_TASK, JPEG_DATA_PREFIX, frameBindingSha256, type FrameObservationRecord } from "./frame-vision-contract.ts";
import { executeFrameVisionTask, parseFrameVisionRequest, readAITaskRequestBody } from "./frame-vision.ts";
import { SafeTaskError } from "./errors.ts";

const user = crypto.randomUUID();
const asset = crypto.randomUUID();
const requestId = crypto.randomUUID();
const jpeg = encode({ width: 2, height: 2, data: new Uint8Array(16).fill(255) }).data;
const image = JPEG_DATA_PREFIX + jpeg.toString("base64");
const frames = [100, 200].map((sourceSampleTimeMs) => ({ frameId: crypto.randomUUID(), sourceAssetId: asset, sourceSampleTimeMs, image }));
const request = () => structuredClone({
  task: FRAME_VISION_TASK, provider: "doubao", input: { frames, sourceAssetDigest: "a".repeat(64), consent: {
    accepted: true, policy: FRAME_VISION_CONSENT, requestId, frameIds: frames.map((frame) => frame.frameId),
  } },
});
const is = (status: string, httpStatus?: number) => (error: unknown) => error instanceof SafeTaskError
  && error.code === status && (httpStatus === undefined || error.httpStatus === httpStatus);

test("requires two actual bounded JPEGs, one asset, unique app IDs and explicit consent", () => {
  assert.equal(parseFrameVisionRequest(request()).input.frames.length, 2);
  for (const alter of [
    (r: ReturnType<typeof request>) => { r.input.consent.accepted = false; },
    (r: ReturnType<typeof request>) => { Object.assign(r.input.consent, { policy: "doubao-visual-semantics-v1" }); },
    (r: ReturnType<typeof request>) => { r.input.consent.frameIds.reverse(); },
    (r: ReturnType<typeof request>) => { r.input.frames.push(r.input.frames[0]); },
    (r: ReturnType<typeof request>) => { r.input.frames[1].frameId = r.input.frames[0].frameId; },
    (r: ReturnType<typeof request>) => { r.input.frames[1].sourceAssetId = crypto.randomUUID(); },
    (r: ReturnType<typeof request>) => { r.input.frames[1].sourceSampleTimeMs = 0; },
    (r: ReturnType<typeof request>) => { r.input.frames[0].image = "https://example.invalid/image.jpg"; },
    (r: ReturnType<typeof request>) => { r.input.frames[0].image = image.replace("jpeg", "png"); },
    (r: ReturnType<typeof request>) => { r.input.frames[0].image = JPEG_DATA_PREFIX + "/9j/2Q=="; },
    (r: ReturnType<typeof request>) => { r.input.frames[0].image = JPEG_DATA_PREFIX + "A".repeat(205_000); },
  ]) {
    const candidate = request();
    alter(candidate);
    assert.throws(() => parseFrameVisionRequest(candidate), is("INVALID_INPUT"));
  }
  assert.throws(() => parseFrameVisionRequest({ ...request(), provider: "kimi" }), is("PROVIDER_NOT_SUPPORTED_FOR_TASK"));
});

test("applies the separate 512 KiB transport limit without raising the 64 KiB text limit", async () => {
  const padded = (task: string, spaces: number) => new Request("http://localhost/", {
    method: "POST", body: JSON.stringify({ task }) + " ".repeat(spaces),
  });
  await assert.rejects(readAITaskRequestBody(padded("editor.editing_brief", 64 * 1024)), is("INVALID_INPUT", 413));
  assert.deepEqual(await readAITaskRequestBody(padded(FRAME_VISION_TASK, 64 * 1024)), { task: FRAME_VISION_TASK });
  await assert.rejects(readAITaskRequestBody(padded(FRAME_VISION_TASK, 512 * 1024)), is("INVALID_INPUT", 413));
});

const encryptionKey = encodeEncryptionKeyForTest(crypto.getRandomValues(new Uint8Array(32)));
const fakeCredential = await encryptCredential("synthetic-test-token", encryptionKey);
const enabled = () => {
  let spent = false;
  const lookups: string[] = [];
  const options: Parameters<typeof executeFrameVisionTask>[2] = {
    approvedUserId: user, approvedRequestId: requestId,
    repository: { async getSavedCredential(id, provider) {
      lookups.push(id);
      return { provider, providerResourceId: "apikey-local", ...fakeCredential };
    } },
    getEncryptionKey: () => encryptionKey,
    reserveCall: async () => { if (spent) return false; spent = true; return true; },
    signal: new AbortController().signal,
  };
  return { options, lookups };
};
const observations = frames.map((frame) => ({ frameId: frame.frameId, description: "色块", uncertainty: "细节不清晰" }));
const reply = (content: string) => Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });

test("persists normalized observations with server-selected provenance and safe optional metrics", async () => {
  for (const usage of [undefined, { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }]) {
    const { options } = enabled();
    const recorded: FrameObservationRecord[] = [];
    options.recording = { source: "MOCK_FIXTURE", save: async (record) => { recorded.push(record); } };
    options.fetcher = async () => Response.json({ id: "private-provider-id", usage, source: "LIVE_UPSTREAM",
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ observations }) } }] });
    const result = await executeFrameVisionTask(user, request(), options);
    const [stored] = recorded;
    assert.equal(stored.source, "MOCK_FIXTURE");
    assert.equal(stored.bindingSha256, await frameBindingSha256(frames, request().input.sourceAssetDigest));
    assert.equal(stored.sourceAssetId, asset);
    assert.deepEqual(stored.observations.map((row) => [row.frameId, row.sourceSampleTimeMs]), frames.map((row) => [row.frameId, row.sourceSampleTimeMs]));
    assert.deepEqual(stored.usage, usage ? { inputTokens: 5, outputTokens: 3, totalTokens: 8 } : null);
    assert.match(stored.responseIdSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(stored), /private-provider-id|base64|synthetic-test-token/);
    assert.deepEqual(result.metadata.frameObservationRecord, stored);
  }
});

test("rejects invalid provider output and reports a storage failure without retry or duplicate dispatch", async () => {
  const { options } = enabled();
  let dispatched = 0;
  options.fetcher = async () => { dispatched++; return reply(JSON.stringify({ observations })); };
  options.recording = { source: "MOCK_FIXTURE", save: async () => { throw new Error("synthetic store failure"); } };
  await assert.rejects(executeFrameVisionTask(user, { ...request(), real: true }, options), is("INVALID_INPUT", 400));
  await assert.rejects(executeFrameVisionTask(user, request(), options), is("OBSERVATION_PERSISTENCE_FAILED", 503));
  await assert.rejects(executeFrameVisionTask(user, request(), options), is("RATE_LIMITED"));
  assert.equal(dispatched, 1);
  const invalid = enabled().options;
  invalid.recording = { source: "MOCK_FIXTURE", save: async () => assert.fail("invalid output must not be stored") };
  invalid.fetcher = async () => reply("{");
  await assert.rejects(executeFrameVisionTask(user, request(), invalid), is("PROVIDER_INVALID_JSON"));
});

test("rejects other users and closed or stale approvals before BYOK lookup, consumes a single permit", async () => {
  const { options, lookups } = enabled();
  let calls = 0;
  options.fetcher = async (url, init) => {
    calls++;
    assert.equal(url, "https://ark.cn-beijing.volces.com/api/v3/chat/completions");
    assert.equal(init?.redirect, "error");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "doubao-seed-2-1-lite-260915");
    assert.equal(body.max_tokens, 768);
    assert.deepEqual(body.messages[1].content.map((part: { type: string }) => part.type),
      ["text", "image_url", "text", "image_url"]);
    assert.equal(body.messages[1].content[1].image_url.url, frames[0].image);
    assert.ok(!String(init?.body).includes(asset));
    assert.ok(!String(init?.body).includes(request().input.sourceAssetDigest));
    return reply(JSON.stringify({ observations: observations.toReversed() }));
  };
  await assert.rejects(executeFrameVisionTask("", request(), options), is("UNAUTHENTICATED"));
  await assert.rejects(executeFrameVisionTask(crypto.randomUUID(), request(), options), is("PROVIDER_NOT_SUPPORTED_FOR_TASK"));
  await assert.rejects(executeFrameVisionTask(user, request(), { ...options, approvedRequestId: undefined }), is("PROVIDER_NOT_SUPPORTED_FOR_TASK"));
  assert.deepEqual(lookups, []);
  const result = await executeFrameVisionTask(user, request(), options);
  assert.deepEqual(result.result.data.observations, observations);
  assert.ok(!JSON.stringify(result).includes("synthetic-test-token"));
  await assert.rejects(executeFrameVisionTask(user, request(), options), is("RATE_LIMITED"));
  assert.equal(calls, 1);
  assert.deepEqual(lookups, [user, user]);
});

test("a permit bound to a different Ark resource cannot reserve or dispatch", async () => {
  const { options } = enabled();
  await assert.rejects(executeFrameVisionTask(user, request(), {
    ...options, approvedResourceId: "apikey-different",
    reserveCall: async () => assert.fail("mismatched credential reserved"),
    fetcher: async () => assert.fail("mismatched credential dispatched"),
  }), is("PROVIDER_AUTH_ERROR", 403));
});

test("fails closed on unknown or duplicate frames, arbitrary fields, invalid JSON, quota and timeout", async () => {
  const scenarios = [
    { code: "PROVIDER_INVALID_JSON", result: () => reply("{") },
    { code: "PROVIDER_SCHEMA_MISMATCH", result: () => reply(JSON.stringify({ observations: [observations[0], observations[0]] })) },
    { code: "PROVIDER_SCHEMA_MISMATCH", result: () => reply(JSON.stringify({ observations: [observations[0], { ...observations[1], frameId: crypto.randomUUID() }] })) },
    { code: "PROVIDER_SCHEMA_MISMATCH", result: () => reply(JSON.stringify({ observations, sourceOut: 300 })) },
    { code: "PROVIDER_SCHEMA_MISMATCH", result: () => reply(JSON.stringify({ observations: [{ ...observations[0], description: "在 250 毫秒" }, observations[1]] })) },
    { code: "PROVIDER_PAYMENT_OR_QUOTA_ERROR", result: () => Response.json({ error: { code: "InsufficientBalance" } }, { status: 403 }) },
  ];
  for (const { code, result } of scenarios) {
    const { options } = enabled();
    let calls = 0;
    await assert.rejects(executeFrameVisionTask(user, request(), { ...options, fetcher: async () => { calls++; return result(); } }), is(code));
    assert.equal(calls, 1);
  }
  const { options } = enabled();
  await assert.rejects(executeFrameVisionTask(user, request(), { ...options, timeoutMs: 4,
    fetcher: async (_url, init) => await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      setTimeout(() => reject(new Error("Test timeout guard")), 30);
    }),
  }), is("PROVIDER_TIMEOUT"));
  const controller = new AbortController();
  controller.abort();
  const alreadyAborted = enabled();
  await assert.rejects(executeFrameVisionTask(user, request(), {
    ...alreadyAborted.options, signal: controller.signal, fetcher: async () => { assert.fail("Cancelled request dispatched"); },
  }), is("TASK_INTERRUPTED", 499));
  assert.deepEqual(alreadyAborted.lookups, []);
});

test("delivered disconnect aborts before dispatch and is distinct from server timeout", async () => {
  for (const phase of ["lookup", "reservation", "upstream"] as const) {
    const controller = new AbortController();
    const { options } = enabled();
    const lookup = options.repository.getSavedCredential;
    const reserve = options.reserveCall;
    let reserves = 0;
    let calls = 0;
    await assert.rejects(executeFrameVisionTask(user, request(), {
      ...options,
      signal: controller.signal,
      repository: { async getSavedCredential(id, provider) {
        if (phase === "lookup") controller.abort();
        return await lookup(id, provider);
      } },
      async reserveCall(id, requestId) {
        reserves++;
        if (phase === "reservation") controller.abort();
        return await reserve(id, requestId);
      },
      async fetcher(_, init) {
        calls++;
        controller.abort();
        init?.signal?.throwIfAborted();
        return new Response(null, { status: 500 });
      },
    }), is("TASK_INTERRUPTED", 499));
    assert.equal(reserves, phase === "lookup" ? 0 : 1);
    assert.equal(calls, phase === "upstream" ? 1 : 0);
  }
});
