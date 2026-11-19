import { audioSelectionForSong, sameSongSelection, type SongSourceRange } from "./editor-song-range.ts";
import { MAX_SONG_SPEED } from "./editor-song-speed.ts";
import { ASSEMBLY_ACTIONS, LYRIC_TIMELINE_CLIP_LIMIT, applyTimelineAssembly, type AssemblyBindings } from "./editor-timeline-assembly.ts";
import { assertSongReorderTiming, previewSemanticReorder, type SongBinding } from "./editor-semantic-reorder.ts";
import {
  AIEditingPlanValidationError,
  applyAIEditingPlan,
  parseAIEditingPlan,
  type EditorAIApplyResult,
  type EditorAIEditingPlan,
  type EditorAIPlanAction,
} from "./editor-ai-requirements.ts";
import {
  NARRATIVE_ACTION_COMPILER_LIMITS,
  type CompiledNarrativeActionPlan,
  type IntervalActionLink,
} from "./editor-narrative-action-compiler.ts";
import { cloneProject, splitTimelineClip, type EditorProject, type TimelineClip } from "./editor-core.ts";
import { parseConstraintSet, type ConstraintSetV1 } from "./editor-constraints.ts";
import {
  ConstraintEnforcementBlockedError,
  validateConstraintContextV1,
  verifyPostApplyConstraintInvariantsV1,
  type ConstraintEnforcementResultV1,
} from "./editor-constraint-enforcement.ts";

/**
 * V2.0D is an atomic boundary around the existing applyAIEditingPlan path.
 * It does not implement action mutations and it does not write editor history.
 * A successful result exposes the one pre-plan snapshot that existing UI
 * history can record as a single logical undo boundary.
 */

export const COMPILED_PLAN_EXECUTION_SCHEMA_VERSION = 1 as const;
export const COMPILED_PLAN_EXECUTION_LIMITS = Object.freeze({
  maxActions: NARRATIVE_ACTION_COMPILER_LIMITS.maxCanonicalActions,
  maxIdentityLength: NARRATIVE_ACTION_COMPILER_LIMITS.maxIdLength,
});

export type CompiledPlanExecutionInput = Readonly<{
  preExecutionProject: EditorProject;
  compiledPlan: CompiledNarrativeActionPlan;
  ownedAssetIds: readonly string[];
  expectedProjectId: string;
  expectedProjectUpdatedAt: string;
  executionUpdatedAt: string;
  constraintContext?: Readonly<{
    intentVersionId: string;
    constraintSetId: string;
    constraintFingerprint: string;
    constraintSet: ConstraintSetV1;
  }>;
  rejectedOperationTuples?: readonly string[];
  songTiming?: Pick<SongBinding, "durationMs" | "timing" | "digest" | "range" | "partial" | "playbackRate">;
  timelineAssembly?: AssemblyBindings;
}>;

export type CompiledActionExecutionStatus =
  | "APPLIED"
  | "NO_OP"
  | "FAILED"
  | "ROLLED_BACK"
  | "NOT_RUN";

export type CompiledActionExecutionEvidence = Readonly<{
  actionIndex: number;
  actionType: string;
  targetId: string;
  intervalId: string;
  selectedAssetId?: string;
  status: CompiledActionExecutionStatus;
  failureCode?: CompiledPlanExecutionFailureCode;
}>;

export type ProjectClipChangeEvidence = Readonly<{
  clipId: string;
  beforeAssetId: string;
  afterAssetId: string;
  changedFields: readonly string[];
}>;

export type ProjectPreservationEvidence = Readonly<{
  projectIdentityPreserved: boolean;
  projectSchemaPreserved: boolean;
  projectTitlePreserved: boolean;
  projectDurationPreserved: boolean;
  projectRatioPreserved: boolean;
  captionsPreserved: boolean;
  audioSelectionPreserved: boolean;
  assetRegistryPreserved: boolean;
  trackIdentityAndOrderPreserved: boolean;
  clipIdentityAndOrderPreserved: boolean;
  unrelatedClipsPreserved: boolean;
  targetTimelineAndTransformPreserved: boolean;
  protectedFieldsPreserved: boolean;
  unexpectedChanges: readonly string[];
  clipChanges: readonly ProjectClipChangeEvidence[];
}>;

export type CompiledPlanExecutionFailureCode =
  | "COMPILED_PLAN_NOT_VALIDATED"
  | "COMPILED_PLAN_VALIDATION_BREACH"
  | "PROJECT_IDENTITY_MISMATCH"
  | "PROJECT_VERSION_MISMATCH"
  | "ACTION_BATCH_LIMIT"
  | "CONFLICTING_BATCH"
  | "CANONICAL_APPLY_REJECTED"
  | "ACTION_APPLICATION_FAILED"
  | "PRESERVATION_CONTRACT_BREACH"
  | "HARD_CONSTRAINT_BLOCKED"
  | "STALE_CONSTRAINT_CONTEXT"
  | "POST_APPLY_CONSTRAINT_VIOLATION";

export type CompiledPlanExecutionResult = Readonly<{
  schemaVersion: typeof COMPILED_PLAN_EXECUTION_SCHEMA_VERSION;
  status: "APPLIED" | "NO_OP" | "FAILED";
  preProject: EditorProject;
  postProject: EditorProject;
  actionResults: readonly CompiledActionExecutionEvidence[];
  appliedActionCount: number;
  noOpActionCount: number;
  failedActionIndex?: number;
  failureCode?: CompiledPlanExecutionFailureCode;
  intentActionMap: readonly IntervalActionLink[];
  preservation: ProjectPreservationEvidence;
  executionFingerprint: string;
  historyBoundary: Readonly<{
    strategy: "EXISTING_PROJECT_SNAPSHOT";
    shouldRecordPlanUndo: boolean;
  }>;
  constraintEnforcement?: ConstraintEnforcementResultV1;
}>;

export class CompiledPlanExecutionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompiledPlanExecutionInputError";
  }
}

/** A typed abort supports controlled integration failures and deterministic tests. */
export class CompiledPlanExecutionAbort extends Error {
  readonly failureCode: CompiledPlanExecutionFailureCode;
  readonly failedActionIndex?: number;

  constructor(
    failureCode: CompiledPlanExecutionFailureCode,
    message: string,
    failedActionIndex?: number,
  ) {
    super(message);
    this.name = "CompiledPlanExecutionAbort";
    this.failureCode = failureCode;
    this.failedActionIndex = failedActionIndex;
  }
}

export type CompiledPlanApplyFunction = (
  value: unknown,
  context: Parameters<typeof applyAIEditingPlan>[1],
) => EditorAIApplyResult;

type ExecutionDependencies = Readonly<{
  applyPlan?: CompiledPlanApplyFunction;
}>;

const INPUT_KEYS = [
  "preExecutionProject",
  "compiledPlan",
  "ownedAssetIds",
  "expectedProjectId",
  "expectedProjectUpdatedAt",
  "executionUpdatedAt",
] as const;
const OPTIONAL_INPUT_KEYS = ["constraintContext", "rejectedOperationTuples", "songTiming", "timelineAssembly"] as const;

const COMPILED_PLAN_KEYS = [
  "schemaVersion",
  "mode",
  "status",
  "sourceNarrativeReference",
  "canonicalPlan",
  "intervalActionMap",
  "unresolvedIntervalIds",
  "unsupportedIntervalIds",
  "warnings",
  "errors",
  "canonicalValidation",
] as const;

const MATCH_MUTABLE_CLIP_FIELDS = new Set([
  "assetId",
  "name",
  "kind",
  "sourceInMs",
  "sourceOutMs",
  "speedCurve",
  "reason",
]);

function inputFail(message: string): never {
  throw new CompiledPlanExecutionInputError(message);
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string, optional: readonly string[] = []): void {
  const actual = Object.keys(value);
  const allowed = new Set([...keys, ...optional]);
  if (keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key)) || actual.some((key) => !allowed.has(key))) {
    inputFail(`${label} contains missing or unknown fields.`);
  }
}

function safeIdentity(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !value
    || value !== value.trim()
    || value.length > COMPILED_PLAN_EXECUTION_LIMITS.maxIdentityLength
    || /\u0000/.test(value)
    || /^(?:blob:|file:|https?:)/i.test(value)
    || /[\\/]/.test(value)
  ) {
    inputFail(`${label} must be a bounded trusted identity.`);
  }
  return value;
}

function exactIsoTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || value.length > 64) {
    inputFail(`${label} must be an ISO timestamp.`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    inputFail(`${label} must be a canonical ISO timestamp.`);
  }
  return value;
}

function validateProjectShape(value: unknown): asserts value is EditorProject {
  if (!plainRecord(value)) inputFail("preExecutionProject must be a project object.");
  if (
    value.schemaVersion !== 2
    || typeof value.id !== "string"
    || !value.id
    || typeof value.updatedAt !== "string"
    || !Number.isFinite(value.durationMs)
    || typeof value.ratio !== "string"
    || !plainRecord(value.audioSelection)
    || !Array.isArray(value.assets)
    || !Array.isArray(value.tracks)
    || !Array.isArray(value.captions)
  ) {
    inputFail("preExecutionProject is not a valid EditorProject shape.");
  }
}

function parseSongSourceRange(value: unknown, durationMs: number): SongSourceRange | undefined {
  if (value === undefined) return undefined;
  if (!plainRecord(value)) inputFail("Invalid song source range.");
  exactKeys(value, ["sourceDurationMs", "sourceInMs", "sourceOutMs"], "song source range");
  const { sourceDurationMs, sourceInMs, sourceOutMs } = value as SongSourceRange;
  const range = Object.freeze({ sourceDurationMs, sourceInMs, sourceOutMs });
  audioSelectionForSong(durationMs, range);
  return range;
}

function parseSongRate(value: unknown, allowed: boolean) {
  if (value === undefined) return undefined;
  if (!allowed || typeof value !== "number" || !Number.isFinite(value) || value <= 1 || value > MAX_SONG_SPEED) inputFail("Invalid approved song playback rate.");
  return value;
}

export function parseCompiledPlanExecutionInput(value: unknown): CompiledPlanExecutionInput {
  if (!plainRecord(value)) inputFail("Execution input must be an object.");
  exactKeys(value, INPUT_KEYS, "Execution input", OPTIONAL_INPUT_KEYS);
  validateProjectShape(value.preExecutionProject);
  if (!plainRecord(value.compiledPlan)) inputFail("compiledPlan must be an object.");
  if (!Array.isArray(value.ownedAssetIds)) inputFail("ownedAssetIds must be an array.");
  const ownedAssetIds = value.ownedAssetIds.map((id, index) => safeIdentity(id, `ownedAssetIds[${index}]`));
  if (new Set(ownedAssetIds).size !== ownedAssetIds.length) {
    inputFail("ownedAssetIds must not contain duplicates.");
  }
  let constraintContext: CompiledPlanExecutionInput["constraintContext"];
  if (value.constraintContext !== undefined) {
    if (!plainRecord(value.constraintContext)) inputFail("constraintContext must be an object.");
    exactKeys(value.constraintContext, ["intentVersionId", "constraintSetId", "constraintFingerprint", "constraintSet"], "constraintContext");
    const constraintSet = parseConstraintSet(value.constraintContext.constraintSet);
    const intentVersionId = safeIdentity(value.constraintContext.intentVersionId, "constraintContext.intentVersionId");
    const constraintSetId = safeIdentity(value.constraintContext.constraintSetId, "constraintContext.constraintSetId");
    const constraintFingerprint = safeIdentity(value.constraintContext.constraintFingerprint, "constraintContext.constraintFingerprint");
    if (intentVersionId !== constraintSet.intentVersionId
      || constraintSetId !== constraintSet.constraintSetId
      || constraintFingerprint !== constraintSet.constraintFingerprint) {
      inputFail("constraintContext identities do not match ConstraintSetV1.");
    }
    constraintContext = Object.freeze({ intentVersionId, constraintSetId, constraintFingerprint, constraintSet });
  }
  let rejectedOperationTuples: readonly string[] | undefined;
  if (value.rejectedOperationTuples !== undefined) {
    if (!Array.isArray(value.rejectedOperationTuples)) inputFail("rejectedOperationTuples must be an array.");
    rejectedOperationTuples = Object.freeze(value.rejectedOperationTuples.map((item, index) => safeIdentity(item, `rejectedOperationTuples[${index}]`)));
  }
  const isAssembly = value.compiledPlan.mode === "SEMANTIC_ASSEMBLY";
  let timelineAssembly: AssemblyBindings | undefined;
  if (isAssembly || value.timelineAssembly !== undefined) {
    const assembly = value.timelineAssembly;
    if (!isAssembly || !plainRecord(assembly) || constraintContext) inputFail("Invalid local assembly context.");
    exactKeys(assembly, ["videos"], "timelineAssembly", ["song", "coverage", "approvedReuseAssetIds", "speedTargetIds"]);
    if (assembly.coverage !== undefined && assembly.coverage !== true) inputFail("Invalid coverage assembly flag.");
    if (!Array.isArray(assembly.videos) || assembly.videos.length < 1 || assembly.videos.length > 10) {
      inputFail("timelineAssembly.videos must contain 1–10 assets.");
    }
    const videos = assembly.videos.map((asset) => {
      if (!plainRecord(asset)) inputFail("Invalid assembly video.");
      exactKeys(asset, ["id", "name", "kind", "durationMs"], "assembly video");
      const id = safeIdentity(asset.id, "assembly video ID");
      const { name, kind, durationMs } = asset;
      if (typeof name !== "string" || !name.trim() || name.length > 260 || kind !== "视频"
        || typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > 15_000) {
        inputFail("Invalid assembly video properties.");
      }
      return Object.freeze({ id, name, kind, durationMs });
    });
    if (new Set(videos.map(({ id }) => id)).size !== videos.length) inputFail("Duplicate assembly assets.");
    let approvedReuseAssetIds: readonly string[] | undefined;
    if (assembly.approvedReuseAssetIds !== undefined) {
      if (!assembly.coverage || !Array.isArray(assembly.approvedReuseAssetIds) || assembly.approvedReuseAssetIds.length > videos.length) inputFail("Invalid replay approval.");
      approvedReuseAssetIds = Object.freeze(assembly.approvedReuseAssetIds.map((id) => safeIdentity(id, "approved replay ID")));
      if (new Set(approvedReuseAssetIds).size !== approvedReuseAssetIds.length || approvedReuseAssetIds.some((id) => !videos.some((video) => video.id === id))) inputFail("Invalid replay asset.");
    }
    let speedTargetIds: readonly string[] | undefined;
    if (assembly.speedTargetIds !== undefined) {
      if (!assembly.coverage || !Array.isArray(assembly.speedTargetIds) || assembly.speedTargetIds.length > LYRIC_TIMELINE_CLIP_LIMIT) inputFail("Invalid speed target scope.");
      speedTargetIds = Object.freeze(assembly.speedTargetIds.map((id) => safeIdentity(id, "approved speed target")));
      if (new Set(speedTargetIds).size !== speedTargetIds.length) inputFail("Duplicate speed targets.");
    }
    let song: AssemblyBindings["song"];
    if (assembly.song !== undefined) {
      if (!plainRecord(assembly.song)) inputFail("Invalid assembly song.");
      exactKeys(assembly.song, ["id", "durationMs", "digest"], "assembly song", ["range", "playbackRate"]);
      const { durationMs, digest } = assembly.song;
      if (typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs < 50
        || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) inputFail("Invalid assembly song properties.");
      const range = parseSongSourceRange(assembly.song.range, durationMs);
      const playbackRate = parseSongRate(assembly.song.playbackRate, Boolean(assembly.coverage && range));
      song = Object.freeze({ id: safeIdentity(assembly.song.id, "assembly song ID"), durationMs, digest, ...(range ? { range } : {}), ...(playbackRate ? { playbackRate } : {}) });
    }
    timelineAssembly = Object.freeze({ videos: Object.freeze(videos), ...(speedTargetIds ? { speedTargetIds } : {}), ...(approvedReuseAssetIds ? { approvedReuseAssetIds } : {}), ...(song ? { song } : {}), ...(assembly.coverage === true ? { coverage: true as const } : {}) });
  }
  let songTiming: CompiledPlanExecutionInput["songTiming"];
  if (value.songTiming !== undefined) {
    const song = value.songTiming;
    if ((value.compiledPlan.mode !== "SEMANTIC_REORDER" && !isAssembly) || !plainRecord(song)) {
      inputFail("songTiming is only allowed for a semantic reorder.");
    }
    exactKeys(song, ["durationMs", "timing"], "songTiming", ["digest", "range", "partial", "playbackRate"]);
    if (song.partial !== undefined && (!timelineAssembly?.coverage || song.partial !== true)) inputFail("Invalid partial lyric coverage.");
    if (song.digest !== undefined && (typeof song.digest !== "string" || !/^[0-9a-f]{64}$/.test(song.digest))) inputFail("Invalid song digest.");
    const { durationMs, timing } = song;
    if (typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs <= 0
      || !Array.isArray(timing) || timing.length > (isAssembly ? LYRIC_TIMELINE_CLIP_LIMIT : 10)) {
      inputFail("songTiming must contain a positive duration and a bounded list of bindings.");
    }
    const bindings = timing.map((binding, index) => {
      const path = `songTiming.timing[${index}]`;
      if (!plainRecord(binding)) inputFail(`${path} must be an object.`);
      exactKeys(binding, ["assetId", "cueId"], path, isAssembly ? ["clipId"] : []);
      return Object.freeze({ assetId: safeIdentity(binding.assetId, path), cueId: safeIdentity(binding.cueId, path),
        ...(binding.clipId === undefined ? {} : { clipId: safeIdentity(binding.clipId, path) }) });
    });
    const range = parseSongSourceRange(song.range, durationMs);
    const playbackRate = parseSongRate(song.playbackRate, Boolean(timelineAssembly?.coverage && range));
    songTiming = Object.freeze({ durationMs, ...(playbackRate ? { playbackRate } : {}), timing: Object.freeze(bindings), ...(range ? { range } : {}),
      ...(song.partial === true ? { partial: true as const } : {}),
      ...(typeof song.digest === "string" ? { digest: song.digest } : {}) });
  }
  return Object.freeze({
    preExecutionProject: value.preExecutionProject,
    compiledPlan: value.compiledPlan as CompiledNarrativeActionPlan,
    ownedAssetIds: Object.freeze(ownedAssetIds),
    expectedProjectId: safeIdentity(value.expectedProjectId, "expectedProjectId"),
    expectedProjectUpdatedAt: exactIsoTimestamp(value.expectedProjectUpdatedAt, "expectedProjectUpdatedAt"),
    executionUpdatedAt: exactIsoTimestamp(value.executionUpdatedAt, "executionUpdatedAt"),
    ...(constraintContext ? { constraintContext } : {}),
    ...(songTiming ? { songTiming } : {}),
    ...(timelineAssembly ? { timelineAssembly } : {}),
    ...(rejectedOperationTuples ? { rejectedOperationTuples } : {}),
  });
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  Object.values(value as Record<string, unknown>).forEach(deepFreeze);
  return value;
}

function snapshotProject(project: EditorProject): EditorProject {
  return deepFreeze(cloneProject(project));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!plainRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, stableValue(value[key])]),
  );
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function structuralProjectValue(project: EditorProject): unknown {
  const { updatedAt: _excludedTimestamp, ...structuralProject } = project;
  return structuralProject;
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Structural, deterministic, non-cryptographic anti-replay correlation value. */
export function createCompiledPlanExecutionFingerprint(
  project: EditorProject,
  compiledPlan: CompiledNarrativeActionPlan,
): string {
  const material = {
    project: structuralProjectValue(project),
    sourceNarrativeReference: compiledPlan.sourceNarrativeReference,
    canonicalPlan: compiledPlan.canonicalPlan,
    intentActionMap: compiledPlan.intervalActionMap,
  };
  return `structural-v1-${fnv1a32(stableJson(material))}`;
}

function clipMap(project: EditorProject): Map<string, TimelineClip> {
  return new Map(project.tracks.flatMap((track) => track.clips).map((clip) => [clip.id, clip]));
}

function changedFields(before: TimelineClip, after: TimelineClip): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys.filter((key) => stableJson(
    (before as unknown as Record<string, unknown>)[key],
  ) !== stableJson((after as unknown as Record<string, unknown>)[key]));
}

function comparePreservation(
  before: EditorProject,
  after: EditorProject,
  targetIds: ReadonlySet<string>,
): ProjectPreservationEvidence {
  const unexpectedChanges: string[] = [];
  const beforeClips = clipMap(before);
  const afterClips = clipMap(after);
  const projectIdentityPreserved = before.id === after.id;
  const projectSchemaPreserved = before.schemaVersion === after.schemaVersion;
  const projectTitlePreserved = before.title === after.title;
  const projectDurationPreserved = before.durationMs === after.durationMs;
  const projectRatioPreserved = before.ratio === after.ratio;
  const captionsPreserved = stableJson(before.captions) === stableJson(after.captions);
  const audioSelectionPreserved = stableJson(before.audioSelection) === stableJson(after.audioSelection);
  const assetRegistryPreserved = stableJson(before.assets) === stableJson(after.assets);
  const trackIdentityAndOrderPreserved = stableJson(before.tracks.map(({ id, type, name, muted, locked }) => (
    { id, type, name, muted, locked }
  ))) === stableJson(after.tracks.map(({ id, type, name, muted, locked }) => (
    { id, type, name, muted, locked }
  )));
  const clipIdentityAndOrderPreserved = stableJson(before.tracks.map((track) => track.clips.map((clip) => clip.id)))
    === stableJson(after.tracks.map((track) => track.clips.map((clip) => clip.id)));
  let unrelatedClipsPreserved = true;
  let targetTimelineAndTransformPreserved = true;
  const clipChanges: ProjectClipChangeEvidence[] = [];

  for (const [clipId, beforeClip] of beforeClips) {
    const afterClip = afterClips.get(clipId);
    if (!afterClip) {
      unexpectedChanges.push(`clip:${clipId}:removed`);
      if (targetIds.has(clipId)) targetTimelineAndTransformPreserved = false;
      else unrelatedClipsPreserved = false;
      continue;
    }
    const fields = changedFields(beforeClip, afterClip);
    if (fields.length) {
      clipChanges.push(Object.freeze({
        clipId,
        beforeAssetId: beforeClip.assetId,
        afterAssetId: afterClip.assetId,
        changedFields: Object.freeze(fields),
      }));
    }
    if (!targetIds.has(clipId) && fields.length) {
      unrelatedClipsPreserved = false;
      unexpectedChanges.push(`clip:${clipId}:unrelated-change`);
    }
    if (targetIds.has(clipId)) {
      const prohibited = fields.filter((field) => !MATCH_MUTABLE_CLIP_FIELDS.has(field));
      if (prohibited.length) {
        targetTimelineAndTransformPreserved = false;
        unexpectedChanges.push(...prohibited.map((field) => `clip:${clipId}:${field}`));
      }
    }
  }
  for (const clipId of afterClips.keys()) {
    if (!beforeClips.has(clipId)) {
      unexpectedChanges.push(`clip:${clipId}:added`);
      if (targetIds.has(clipId)) targetTimelineAndTransformPreserved = false;
      else unrelatedClipsPreserved = false;
    }
  }

  const protectedChecks = [
    [projectIdentityPreserved, "project:id"],
    [projectSchemaPreserved, "project:schemaVersion"],
    [projectTitlePreserved, "project:title"],
    [projectDurationPreserved, "project:durationMs"],
    [projectRatioPreserved, "project:ratio"],
    [captionsPreserved, "project:captions"],
    [audioSelectionPreserved, "project:audioSelection"],
    [assetRegistryPreserved, "project:assets"],
    [trackIdentityAndOrderPreserved, "project:track-identity-order"],
    [clipIdentityAndOrderPreserved, "project:clip-identity-order"],
  ] as const;
  for (const [preserved, label] of protectedChecks) {
    if (!preserved) unexpectedChanges.push(label);
  }
  const protectedFieldsPreserved = unexpectedChanges.length === 0
    && unrelatedClipsPreserved
    && targetTimelineAndTransformPreserved;
  return deepFreeze({
    projectIdentityPreserved,
    projectSchemaPreserved,
    projectTitlePreserved,
    projectDurationPreserved,
    projectRatioPreserved,
    captionsPreserved,
    audioSelectionPreserved,
    assetRegistryPreserved,
    trackIdentityAndOrderPreserved,
    clipIdentityAndOrderPreserved,
    unrelatedClipsPreserved,
    targetTimelineAndTransformPreserved,
    protectedFieldsPreserved,
    unexpectedChanges: Object.freeze(unexpectedChanges),
    clipChanges: Object.freeze(clipChanges),
  });
}


/** Validate the canonical split result against the existing split primitive. */
function splitPreservation(before: EditorProject, after: EditorProject, action: EditorAIPlanAction): ProjectPreservationEvidence {
  try {
    const expected = cloneProject(before);
    const track = expected.tracks.find((row) => row.type === "video" && !row.locked && row.clips.some((clip) => clip.id === action.targetId));
    if (!track || expected.captions.some((caption) => caption.videoClipId === action.targetId)) throw new Error();
    const index = track.clips.findIndex((clip) => clip.id === action.targetId);
    const output = after.tracks.find((row) => row.id === track.id)?.clips.slice(index, index + 2);
    const oldIds = clipMap(before);
    if (output?.length !== 2 || output.some((clip) => oldIds.has(clip.id))) throw new Error();
    let idIndex = 0;
    const children = splitTimelineClip({ ...track.clips[index], reason: action.reason },
      Math.round(action.splitAtSeconds! * 1000), () => output[idIndex++].id);
    track.clips.splice(index, 1, ...children);
    if (stableJson(structuralProjectValue(expected)) === stableJson(structuralProjectValue(after))) {
      return deepFreeze({ ...emptyPreservation(before), clipIdentityAndOrderPreserved: false });
    }
  } catch { /* Invalid output rolls back the entire project. */ }
  return deepFreeze({ ...comparePreservation(before, after, new Set([action.targetId])),
    protectedFieldsPreserved: false, unexpectedChanges: ["split:canonical-result-mismatch"] });
}

function compiledPlanFailure(plan: CompiledNarrativeActionPlan): CompiledPlanExecutionFailureCode | undefined {
  if (!plainRecord(plan)) return "COMPILED_PLAN_VALIDATION_BREACH";
  const actualKeys = Object.keys(plan);
  if (
    actualKeys.length !== COMPILED_PLAN_KEYS.length
    || actualKeys.some((key) => !COMPILED_PLAN_KEYS.includes(key as typeof COMPILED_PLAN_KEYS[number]))
  ) {
    return "COMPILED_PLAN_VALIDATION_BREACH";
  }
  if (
    plan.schemaVersion !== 1
    || (plan.mode !== "INITIAL_PLAN" && plan.mode !== "CONFIRMED_VISUAL_SPLIT" && plan.mode !== "SEMANTIC_REORDER" && plan.mode !== "SEMANTIC_ASSEMBLY")
    || !plainRecord(plan.canonicalValidation)
    || plan.canonicalValidation.parser !== "parseAIEditingPlan"
    || plan.canonicalValidation.valid !== true
    || !Array.isArray(plan.intervalActionMap)
    || !Array.isArray(plan.unresolvedIntervalIds)
    || !Array.isArray(plan.unsupportedIntervalIds)
    || !Array.isArray(plan.warnings)
    || !Array.isArray(plan.errors)
  ) return "COMPILED_PLAN_VALIDATION_BREACH";
  if (plan.status !== "VALIDATED") return "COMPILED_PLAN_NOT_VALIDATED";
  if (plan.unresolvedIntervalIds.length || plan.unsupportedIntervalIds.length || plan.errors.length) {
    return "COMPILED_PLAN_VALIDATION_BREACH";
  }
  let canonicalPlan: EditorAIEditingPlan;
  try {
    canonicalPlan = parseAIEditingPlan(plan.canonicalPlan);
  } catch {
    return "COMPILED_PLAN_VALIDATION_BREACH";
  }
  if (stableJson(canonicalPlan) !== stableJson(plan.canonicalPlan)) {
    return "COMPILED_PLAN_VALIDATION_BREACH";
  }
  if (canonicalPlan.actions.length > COMPILED_PLAN_EXECUTION_LIMITS.maxActions) return "ACTION_BATCH_LIMIT";
  const allowedAction = plan.mode === "SEMANTIC_REORDER" ? "REORDER_CLIP" : plan.mode === "CONFIRMED_VISUAL_SPLIT" ? "SPLIT_CLIP" : "MATCH_ASSET_TO_SEGMENT";
  const assembly = plan.mode === "SEMANTIC_ASSEMBLY";
  if (canonicalPlan.actions.some((action) => assembly
    ? !ASSEMBLY_ACTIONS.some((type) => type === action.type) : action.type !== allowedAction)
    || (assembly && (canonicalPlan.actions.length < 1 || canonicalPlan.actions.length > 20))
    || (plan.mode === "CONFIRMED_VISUAL_SPLIT" && canonicalPlan.actions.length !== 1)
    || (plan.mode === "SEMANTIC_REORDER" && (canonicalPlan.actions.length < 1 || canonicalPlan.actions.length > 9))) {
    return "COMPILED_PLAN_VALIDATION_BREACH";
  }
  if (new Set(canonicalPlan.actions.map((action) => assembly ? action.type + ":" + action.targetId : action.targetId)).size !== canonicalPlan.actions.length) {
    return "CONFLICTING_BATCH";
  }
  if (new Set(canonicalPlan.actions.map((action) => stableJson(action))).size !== canonicalPlan.actions.length) {
    return "CONFLICTING_BATCH";
  }
  const compiledLinks = plan.intervalActionMap.filter((link) => link.status === "COMPILED");
  if (compiledLinks.length !== canonicalPlan.actions.length) return "COMPILED_PLAN_VALIDATION_BREACH";
  const indices = new Set<number>();
  for (const link of compiledLinks) {
    if (
      !Number.isInteger(link.actionIndex)
      || link.actionIndex! < 0
      || link.actionIndex! >= canonicalPlan.actions.length
      || indices.has(link.actionIndex!)
    ) return "COMPILED_PLAN_VALIDATION_BREACH";
    indices.add(link.actionIndex!);
    const action = canonicalPlan.actions[link.actionIndex!];
    if (
      link.actionType !== action.type
      || link.targetClipId !== action.targetId
      || link.selectedAssetId !== (action.assetId || undefined)
    ) return "COMPILED_PLAN_VALIDATION_BREACH";
  }
  return undefined;
}

function actionEvidence(
  plan: CompiledNarrativeActionPlan,
  statuses: readonly CompiledActionExecutionStatus[],
  failureCode?: CompiledPlanExecutionFailureCode,
): CompiledActionExecutionEvidence[] {
  const actions = Array.isArray(plan.canonicalPlan?.actions) ? plan.canonicalPlan.actions : [];
  const links = Array.isArray(plan.intervalActionMap) ? plan.intervalActionMap : [];
  return actions.map((action, actionIndex) => {
    const link = links.find((item) => item.actionIndex === actionIndex);
    return Object.freeze({
      actionIndex,
      actionType: action.type,
      targetId: action.targetId,
      intervalId: link?.intervalId ?? "UNMAPPED",
      ...(action.assetId ? { selectedAssetId: action.assetId } : {}),
      status: statuses[actionIndex] ?? "FAILED",
      ...(failureCode ? { failureCode } : {}),
    });
  });
}

function failureStatuses(actionCount: number, failedActionIndex?: number): CompiledActionExecutionStatus[] {
  if (failedActionIndex === undefined || failedActionIndex < 0 || failedActionIndex >= actionCount) {
    return Array.from({ length: actionCount }, () => "FAILED" as const);
  }
  return Array.from({ length: actionCount }, (_, index) => (
    index < failedActionIndex ? "ROLLED_BACK" : index === failedActionIndex ? "FAILED" : "NOT_RUN"
  ));
}

function emptyPreservation(project: EditorProject): ProjectPreservationEvidence {
  return comparePreservation(project, project, new Set());
}

function failedResult(
  preProject: EditorProject,
  compiledPlan: CompiledNarrativeActionPlan,
  fingerprint: string,
  failureCode: CompiledPlanExecutionFailureCode,
  failedActionIndex?: number,
  preservation: ProjectPreservationEvidence = emptyPreservation(preProject),
  constraintEnforcement?: ConstraintEnforcementResultV1,
): CompiledPlanExecutionResult {
  const postProject = snapshotProject(preProject);
  return deepFreeze({
    schemaVersion: COMPILED_PLAN_EXECUTION_SCHEMA_VERSION,
    status: "FAILED" as const,
    preProject,
    postProject,
    actionResults: Object.freeze(actionEvidence(
      compiledPlan,
      failureStatuses(compiledPlan.canonicalPlan?.actions?.length ?? 0, failedActionIndex),
      failureCode,
    )),
    appliedActionCount: 0,
    noOpActionCount: 0,
    ...(failedActionIndex === undefined ? {} : { failedActionIndex }),
    failureCode,
    intentActionMap: compiledPlan.intervalActionMap ?? Object.freeze([]),
    preservation,
    executionFingerprint: fingerprint,
    historyBoundary: Object.freeze({
      strategy: "EXISTING_PROJECT_SNAPSHOT" as const,
      shouldRecordPlanUndo: false,
    }),
    ...(constraintEnforcement ? { constraintEnforcement } : {}),
  });
}

function provisionalFingerprint(project: EditorProject, plan: CompiledNarrativeActionPlan): string {
  try {
    return createCompiledPlanExecutionFingerprint(project, plan);
  } catch {
    return `structural-v1-${fnv1a32(stableJson(structuralProjectValue(project)))}`;
  }
}

function targetChanged(before: EditorProject, after: EditorProject, action: EditorAIPlanAction): boolean {
  const beforeClip = clipMap(before).get(action.targetId);
  const afterClip = clipMap(after).get(action.targetId);
  return stableJson(beforeClip) !== stableJson(afterClip);
}

export function executeCompiledNarrativeActionPlan(
  value: unknown,
  dependencies: ExecutionDependencies = {},
): CompiledPlanExecutionResult {
  const input = parseCompiledPlanExecutionInput(value);
  const preProject = snapshotProject(input.preExecutionProject);
  const fingerprint = provisionalFingerprint(preProject, input.compiledPlan);
  if (input.expectedProjectId !== preProject.id) {
    return failedResult(preProject, input.compiledPlan, fingerprint, "PROJECT_IDENTITY_MISMATCH");
  }
  if (input.expectedProjectUpdatedAt !== preProject.updatedAt) {
    return failedResult(preProject, input.compiledPlan, fingerprint, "PROJECT_VERSION_MISMATCH");
  }
  const constraintContext = input.constraintContext;
  const preExecutionConstraintCheck = validateConstraintContextV1(
    preProject,
    constraintContext?.constraintSet,
    constraintContext ? {
      intentVersionId: constraintContext.intentVersionId,
      constraintSetId: constraintContext.constraintSetId,
      constraintFingerprint: constraintContext.constraintFingerprint,
    } : undefined,
  );
  if (preExecutionConstraintCheck.status !== "ALLOWED") {
    return failedResult(
      preProject,
      input.compiledPlan,
      fingerprint,
      preExecutionConstraintCheck.status === "STALE_CONSTRAINT_CONTEXT"
        ? "STALE_CONSTRAINT_CONTEXT"
        : "HARD_CONSTRAINT_BLOCKED",
      undefined,
      emptyPreservation(preProject),
      preExecutionConstraintCheck,
    );
  }
  const planFailure = compiledPlanFailure(input.compiledPlan);
  if (planFailure) return failedResult(preProject, input.compiledPlan, fingerprint, planFailure);

  const actions = input.compiledPlan.canonicalPlan.actions;
  if (actions.length === 0) {
    const postProject = snapshotProject(preProject);
    return deepFreeze({
      schemaVersion: COMPILED_PLAN_EXECUTION_SCHEMA_VERSION,
      status: "NO_OP" as const,
      preProject,
      postProject,
      actionResults: Object.freeze([]),
      appliedActionCount: 0,
      noOpActionCount: 0,
      intentActionMap: input.compiledPlan.intervalActionMap,
      preservation: emptyPreservation(preProject),
      executionFingerprint: fingerprint,
      historyBoundary: Object.freeze({
        strategy: "EXISTING_PROJECT_SNAPSHOT" as const,
        shouldRecordPlanUndo: false,
      }),
      ...(constraintContext ? { constraintEnforcement: preExecutionConstraintCheck } : {}),
    });
  }

  let expectedReorder: EditorProject | undefined;
  if (input.compiledPlan.mode === "SEMANTIC_REORDER" || input.timelineAssembly) {
    try {
      expectedReorder = input.timelineAssembly
        ? applyTimelineAssembly(preProject, actions, input.timelineAssembly, new Set(input.ownedAssetIds), !!input.songTiming?.timing.length)
        : actions.reduce((project, action) => previewSemanticReorder(project, action, !!input.songTiming), preProject);
      if ((input.timelineAssembly?.song && (input.songTiming?.durationMs !== input.timelineAssembly.song.durationMs
        || input.songTiming?.digest !== input.timelineAssembly.song.digest
        || input.songTiming?.playbackRate !== input.timelineAssembly.song.playbackRate
        || !sameSongSelection(audioSelectionForSong(input.timelineAssembly.song.durationMs, input.timelineAssembly.song.range),
          audioSelectionForSong(input.songTiming.durationMs, input.songTiming.range))))
        || (input.timelineAssembly && preProject.audioSelection.sourceDurationMs > 0 && !input.songTiming)) {
        throw new Error("Song duration is not bound to the reviewed plan.");
      }
      const timedInserts = actions.filter((action) => action.type === "INSERT_VIDEO_CLIP" && action.sourceInMs !== undefined);
      if (input.timelineAssembly?.coverage && !input.songTiming?.partial) throw new Error("Coverage requires verified song timing scope.");
      if (timedInserts.length && (!input.songTiming || (!input.timelineAssembly?.coverage && input.songTiming.timing.length !== timedInserts.length)
        || input.songTiming.timing.some((row) => !timedInserts.some((action) => action.targetId === row.clipId && row.assetId === action.assetId)))) {
        throw new Error("Ranged inserts must match the reviewed lyric cue bindings.");
      }
      if (input.timelineAssembly?.speedTargetIds?.some(id => input.songTiming?.timing.some(cue => cue.clipId === id))) throw new Error("Timed semantic shots cannot be slowed.");
      if (input.songTiming?.playbackRate && input.songTiming.timing.length) throw new Error("Retimed song conflicts with locked semantic intervals.");
      if (input.songTiming) assertSongReorderTiming(expectedReorder, input.songTiming);
    }
    catch { return failedResult(preProject, input.compiledPlan, fingerprint, "CANONICAL_APPLY_REJECTED"); }
  }
  const workingProject = cloneProject(preProject);
  const applyPlan = dependencies.applyPlan ?? applyAIEditingPlan;
  let applied: EditorAIApplyResult;
  try {
    applied = applyPlan(input.compiledPlan.canonicalPlan, {
      project: workingProject,
      ownedAssetIds: new Set(input.ownedAssetIds),
      audioSourceDurationMs: workingProject.audioSelection.sourceDurationMs,
      nowIso: input.executionUpdatedAt,
      ...(input.timelineAssembly ? { timelineAssembly: input.timelineAssembly, assemblyUsesTimedCaptions: !!input.songTiming?.timing.length } : {}),
      ...(constraintContext ? {
        constraintSet: constraintContext.constraintSet,
        constraintContext: {
          intentVersionId: constraintContext.intentVersionId,
          constraintSetId: constraintContext.constraintSetId,
          constraintFingerprint: constraintContext.constraintFingerprint,
        },
      } : {}),
      ...(input.rejectedOperationTuples ? { rejectedOperationTuples: input.rejectedOperationTuples } : {}),
    });
  } catch (error) {
    if (error instanceof CompiledPlanExecutionAbort) {
      return failedResult(preProject, input.compiledPlan, fingerprint, error.failureCode, error.failedActionIndex);
    }
    if (error instanceof ConstraintEnforcementBlockedError) {
      return failedResult(
        preProject,
        input.compiledPlan,
        fingerprint,
        error.result.status === "STALE_CONSTRAINT_CONTEXT" ? "STALE_CONSTRAINT_CONTEXT" : "HARD_CONSTRAINT_BLOCKED",
        undefined,
        emptyPreservation(preProject),
        error.result,
      );
    }
    return failedResult(
      preProject,
      input.compiledPlan,
      fingerprint,
      error instanceof AIEditingPlanValidationError
        ? "CANONICAL_APPLY_REJECTED"
        : "ACTION_APPLICATION_FAILED",
    );
  }

  if (
    applied.applied.length !== actions.length
    || applied.applied.some((item, index) => item.type !== actions[index].type)
    || applied.project.updatedAt !== input.executionUpdatedAt
  ) {
    return failedResult(preProject, input.compiledPlan, fingerprint, "ACTION_APPLICATION_FAILED");
  }

  const candidatePostProject = snapshotProject(applied.project);
  const postApplyConstraintCheck = verifyPostApplyConstraintInvariantsV1({
    preProject,
    candidateProject: candidatePostProject,
    constraintSet: constraintContext?.constraintSet,
    expectedContext: constraintContext ? {
      intentVersionId: constraintContext.intentVersionId,
      constraintSetId: constraintContext.constraintSetId,
      constraintFingerprint: constraintContext.constraintFingerprint,
    } : undefined,
  });
  if (postApplyConstraintCheck.status !== "ALLOWED") {
    return failedResult(
      preProject,
      input.compiledPlan,
      fingerprint,
      postApplyConstraintCheck.status === "STALE_CONSTRAINT_CONTEXT"
        ? "STALE_CONSTRAINT_CONTEXT"
        : "POST_APPLY_CONSTRAINT_VIOLATION",
      undefined,
      emptyPreservation(preProject),
      postApplyConstraintCheck,
    );
  }
  const targetIds = new Set(actions.map((action) => action.targetId));
  const preservation = input.compiledPlan.mode === "CONFIRMED_VISUAL_SPLIT"
    ? splitPreservation(preProject, candidatePostProject, actions[0])
    : expectedReorder && stableJson(structuralProjectValue(expectedReorder)) === stableJson(structuralProjectValue(candidatePostProject))
      ? deepFreeze({ ...emptyPreservation(preProject), clipIdentityAndOrderPreserved: false, targetTimelineAndTransformPreserved: false })
      : comparePreservation(preProject, candidatePostProject, targetIds);
  if (expectedReorder && stableJson(structuralProjectValue(expectedReorder)) !== stableJson(structuralProjectValue(candidatePostProject))) {
    return failedResult(preProject, input.compiledPlan, fingerprint, "PRESERVATION_CONTRACT_BREACH");
  }
  if (!preservation.protectedFieldsPreserved) {
    return failedResult(
      preProject,
      input.compiledPlan,
      fingerprint,
      "PRESERVATION_CONTRACT_BREACH",
      undefined,
      preservation,
    );
  }
  const statuses = actions.map((action) => (
    (action.type === "SET_PRIMARY_SONG" ? preProject.primarySongAssetId !== candidatePostProject.primarySongAssetId
      : targetChanged(preProject, candidatePostProject, action)) ? "APPLIED" as const : "NO_OP" as const
  ));
  const actionResults = actionEvidence(input.compiledPlan, statuses);
  const appliedActionCount = statuses.filter((status) => status === "APPLIED").length;
  const noOpActionCount = statuses.filter((status) => status === "NO_OP").length;
  const status = appliedActionCount > 0 ? "APPLIED" as const : "NO_OP" as const;
  return deepFreeze({
    schemaVersion: COMPILED_PLAN_EXECUTION_SCHEMA_VERSION,
    status,
    preProject,
    postProject: candidatePostProject,
    actionResults: Object.freeze(actionResults),
    appliedActionCount,
    noOpActionCount,
    intentActionMap: input.compiledPlan.intervalActionMap,
    preservation,
    executionFingerprint: fingerprint,
    historyBoundary: Object.freeze({
      strategy: "EXISTING_PROJECT_SNAPSHOT" as const,
      shouldRecordPlanUndo: status === "APPLIED",
    }),
    ...(constraintContext ? { constraintEnforcement: postApplyConstraintCheck } : {}),
  });
}
