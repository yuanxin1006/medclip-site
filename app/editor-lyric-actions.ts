import { editorTopicsForTextV1 } from "./editor-caption-concepts.ts";
import { hasReviewedLyricTiming, usableSubtitleTiming, type TimelineCaption } from "./editor-core.ts";

const actions = [
  ["问诊", /问诊|主诉|病史|医患交流|询问病情/g, "a clinician and a patient seated facing each other and conversing", /问诊|医患交流|询问病情/],
  ["视诊", /视诊|视触叩听|观察体征/g, "a clinician visually inspecting a patient during an examination", /视诊|目视检查/],
  ["触诊", /(?<!淋巴结)触诊|视触叩听/g, "a clinician examining a patient's body by palpating with the fingers", /触诊|手指按压|用手按压/],
  ["叩诊", /叩诊|视触叩听/g, "a clinician tapping a patient's chest with two fingers during a percussion examination", /叩诊|手指叩击|手指轻叩/],
  ["听诊", /听诊|视触叩听|听呼吸音/g, "a clinician holding a stethoscope chestpiece against a patient's body", /听诊动作|正在听诊|进行听诊|听诊器.{0,12}(?:贴|放在|接触)|(?:贴|放在|接触).{0,12}听诊器/],
  ["嗅诊", /嗅诊|闻气味/g, "a clinician leaning closer to smell during a medical examination", /嗅诊|闻气味/],
  ["测体温", /(?:测量?|检查)?体温|体温计/g, "a clinician measuring a patient's temperature with a thermometer", /测.{0,2}体温|体温计.{0,12}(?:对准|放|贴)/],
  ["测脉搏", /(?:测量?|数)?脉搏|切脉/g, "a clinician pressing two fingers against a patient's wrist to check the pulse", /测.{0,2}脉搏|数脉搏|切脉|手指.{0,12}按.{0,8}手腕/],
  ["观察呼吸", /观察呼吸|检查呼吸|数呼吸|(?<!听)呼吸(?!音)/g, "a clinician watching a patient's chest rise and fall to count breathing", /观察呼吸|检查呼吸|观察.{0,8}胸廓起伏/],
  ["测血压", /(?:测量?)?血压|血压计/g, "a clinician measuring blood pressure with an inflated cuff secured on a patient's upper arm", /测.{0,2}血压|袖带.{0,12}上臂|上臂.{0,12}袖带/],
  ["皮肤检查", /皮肤检查|检查皮肤|皮肤(?=黏膜|粘膜|.{0,8}探查)/g, "a clinician examining the patient's exposed skin closely during a physical exam", /皮肤检查|检查皮肤|观察.{0,8}皮肤/],
  ["黏膜检查", /[黏粘]膜检查|检查[黏粘]膜|[黏粘]膜(?=.{0,8}探查)/g, "a clinician examining the inside of a patient's mouth with a penlight", /[黏粘]膜检查|检查[黏粘]膜|照向.{0,8}口腔/],
  ["淋巴结触诊", /淋巴结(?:触诊|检查)?/g, "a clinician palpating lymph nodes with fingertips on a patient's neck", /淋巴结.{0,8}触诊|触诊.{0,8}淋巴结|手指.{0,8}按.{0,8}颈部/],
  ["展示杯子", /展示(?:保温)?杯子|展示保温杯/g, "an insulated tumbler or mug", /保温杯|杯子/],
  ["展示教材书页", /展示(?:打开的)?教材(?:书页)?|展示书页/g, "an open textbook with printed pages", /教材|书页/],
  ["书写病历", /书写病历|记录病历|写病历|填写病历/g, "a clinician writing notes on a patient chart", /书写病历|记录病历|写病历|填写病历/],
] as const;

export function lyricActionLabel(subject: string) {
  return actions.find(([title]) => title === subject)?.[2]
    ?? editorTopicsForTextV1(subject).find(({ topic }) => topic.title === subject)?.topic.label;
}

export function lyricActionObservation(subject: string, description: string) {
  return actions.find(([title]) => title === subject)?.[3].test(description);
}

export function isClinicalLyricAction(subject: string) {
  return !subject.startsWith("展示") && actions.some(([title]) => title === subject);
}

export const MAX_LYRIC_CHARS = 4_000;
export const MAX_LYRIC_TARGETS = 64;
export type LyricActionTarget = Readonly<{
  id: string; lyricSegmentId: string; lyricText: string; actionConcept: string | null;
  songStartMs?: number; songEndMs?: number; cue?: TimelineCaption;
}>;

function extractConcepts(text: string) {
  const affirmative = text.split(/[，。；！？,.;!?]/u).filter((part) =>
    !/(不进行|无需|不要|不做|未见|没有|未做|不必|不是)/.test(part)).join(" ");
  const found = actions.flatMap(([action, pattern], index) => {
    return [...affirmative.matchAll(pattern)].map((match) => ({ action, offset: match.index, index }));
  }).sort((a, b) => a.offset - b.offset || a.index - b.index);
  if (found.length) {
    const filtered = found.filter((item, i) => !found.slice(0, i).some((prior) =>
      prior.action === item.action && item.offset - prior.offset < 12));
    return filtered.map(({ action, offset }) => ({
      action,
      phrase: affirmative.slice(offset, Math.min(offset + 38, filtered.find((item) => item.offset > offset)?.offset ?? affirmative.length)).trim(),
    }));
  }
  // Reuse the editor's contextual concept parser for clearly observable non-clinical scenes.
  const topics = editorTopicsForTextV1(affirmative).filter(({ topic }) =>
    ["city-night", "campus-activity", "exercise"].includes(topic.id));
  if (topics.length) return topics.map(({ topic }) => ({ action: topic.title, phrase: affirmative }));
  // Unmapped but observable wording can still retrieve saved descriptions with lexical evidence.
  const observable = affirmative.match(/(?:用|拿|把|将).{1,18}(?:放|贴|戴|按|叩|测|探查|查看)|(?:书写|展示|打开|拿起|走向|弯腰|转身|举起|按压).{1,18}/u);
  return observable ? [{ action: observable[0], phrase: observable[0] }] : [];
}

export function looksLikeLyricActions(text: string) {
  if (text.includes("\n") || (text.length > 160 && !/^(?:请)?先/.test(text))) return true;
  return !/(?:再展示|然后展示|后展示|把.{1,80}放在)/u.test(text) && extractConcepts(text).length >= 2;
}

export function segmentLyricActions(input: { text?: string; captions?: readonly TimelineCaption[]; songDigest?: string; useExistingTiming?: boolean }) {
  const text = input.text?.trim() ?? "";
  if (text.length > MAX_LYRIC_CHARS || (input.captions && input.captions.length > MAX_LYRIC_TARGETS)) {
    throw new Error("歌词超出本地分析预算，请分段处理。");
  }
  // Existing subtitle cue identity is preserved. Untimed prose is split by punctuation
  // and action concepts, even when there are no written sentence separators.
  const lines = input.captions
    ? [...input.captions].sort((a, b) => a.startMs - b.startMs).map((cue) => ({ id: cue.id, text: cue.text.trim(), cue }))
    : text.split(/[\r\n，。；！？、,;!?]+/u).map((line, i) => ({ id: "lyric-" + (i + 1), text: line.trim(), cue: undefined }));
  const targets: LyricActionTarget[] = [];
  for (const row of lines) {
    if (!row.text) continue;
    const concepts: { action: string | null; phrase: string }[] = extractConcepts(row.text);
    if (!concepts.length) concepts.push({ action: null, phrase: row.text });
    for (const [i, concept] of concepts.entries()) {
      const actionConcept = concept.action ?? (input.useExistingTiming ? row.text : null);
      const cue = row.cue;
      const timed = cue && (hasReviewedLyricTiming(cue, input.songDigest) || (input.useExistingTiming && usableSubtitleTiming(cue, input.songDigest)))
        && Number.isSafeInteger(cue.startMs) && Number.isSafeInteger(cue.endMs) && cue.startMs >= 0 && cue.endMs > cue.startMs;
      targets.push({ id: row.id + "-" + i, lyricSegmentId: row.id, lyricText: cue ? row.text : concept.phrase || row.text, actionConcept,
        ...(timed ? { cue, songStartMs: cue.startMs, songEndMs: cue.endMs } : {}) });
    }
  }
  if (!targets.length || targets.length > MAX_LYRIC_TARGETS) throw new Error("请提供 1–64 个歌词动作或短句。");
  return targets;
}
