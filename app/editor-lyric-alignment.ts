import { pinyin } from "pinyin-pro";
import { detectSpeechRegions, type SpeechRegion, type TranscriptionChunk, type TranscriptionOutput } from "./transcription-core.ts";
import type { TimelineCaption } from "./editor-core.ts";

export const LYRIC_ALIGNMENT_LIMITS = Object.freeze({ durationMs: 300_000, chars: 4000, lines: 96, recognizedChars: 6000, fileBytes: 40 * 1024 * 1024 });
type TimedWord = Readonly<{ text: string; startMs: number; endMs: number; lyricWindow?: true }>;
export type LyricTimingRow = Readonly<{
  id: string; text: string; startMs: number | null; endMs: number | null;
  evidence?: Readonly<{ source: "LOCAL_WHISPER" | "LOCAL_WHISPER_WINDOW"; words: readonly TimedWord[]; textScore: number }>;
  reason?: string;
  confirmed: boolean;
  edited?: boolean;
  textSource?: TimelineCaption["lyricTextSource"];
  timingSource?: TimelineCaption["lyricTimingSource"];
}>;

function letters(text: string) {
  return Array.from(text.normalize("NFKC").toLowerCase().matchAll(/[\p{L}\p{N}]/gu), (match) => match[0]);
}

export function splitPlainLyrics(text: string) {
  if (text.length > LYRIC_ALIGNMENT_LIMITS.chars) throw new Error("歌词超过 4000 字，请分段校准。");
  const phrases = text.split(/[\r\n。！？!?；;，,]+/u).map((line) => line.trim()).filter((line) => letters(line).length > 0);
  const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
  const lines = phrases.flatMap((phrase) => {
    if (letters(phrase).length <= 26) return [phrase];
    const parts: string[] = [];
    let line = "";
    for (const { segment } of segmenter.segment(phrase)) {
      if (letters(line).length >= 16 && letters(line + segment).length > 24) {
        parts.push(line.trim()); line = "";
      }
      line += segment;
    }
    if (line.trim()) parts.push(line.trim());
    return parts;
  });
  if (!lines.length || lines.length > LYRIC_ALIGNMENT_LIMITS.lines) throw new Error("请提供 1–96 句歌词。");
  return lines;
}

function observedWords(output: TranscriptionOutput, durationMs: number) {
  const words: TimedWord[] = [];
  for (const chunk of output.chunks ?? []) {
    const [rawStart, rawEnd] = chunk.timestamp ?? [];
    if (typeof rawStart !== "number" || typeof rawEnd !== "number" || !Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    const startMs = Math.round(rawStart * 1000), endMs = Math.round(rawEnd * 1000);
    const text = chunk.text?.trim() ?? "";
    if (!letters(text).length || startMs < (words.at(-1)?.endMs ?? 0) || startMs < 0 || endMs > durationMs || endMs <= startMs) continue;
    words.push({ text, startMs, endMs, ...(chunk.lyricWindow ? { lyricWindow: true } : {}) });
  }
  return words;
}

// Exact and same-syllable matches have distinct weights. Extra ASR characters can be skipped.
// Retain the traceback so every accepted boundary comes from a specific Whisper token.
function phonetics(chars: readonly string[], cache: Map<string, string>) {
  return chars.map((character) => {
    const saved = cache.get(character);
    if (saved !== undefined) return saved;
    const sound = /\p{Script=Han}/u.test(character) ? pinyin(character, { toneType: "none" }) : "";
    cache.set(character, sound);
    return sound;
  });
}

function monotoneMatches(lyrics: readonly string[], recognized: readonly string[], lyricSounds: readonly string[], asrSounds: readonly string[]) {
  const columns = recognized.length + 1;
  const trace = new Uint8Array((lyrics.length + 1) * columns);
  let previous = new Uint16Array(columns), next = new Uint16Array(columns);
  for (let i = 1; i <= lyrics.length; i++) {
    for (let j = 1; j < columns; j++) {
      const exact = lyrics[i - 1] === recognized[j - 1];
      const soundsLike = !exact && lyricSounds[i - 1] && lyricSounds[i - 1] === asrSounds[j - 1];
      const diagonal = exact || soundsLike ? previous[j - 1] + (exact ? 4 : 3) : -1;
      const left = next[j - 1], up = previous[j];
      if (left >= up && left >= diagonal) { next[j] = left; trace[i * columns + j] = 1; }
      else if (up >= diagonal) { next[j] = up; trace[i * columns + j] = 2; }
      else { next[j] = diagonal; trace[i * columns + j] = 3; }
    }
    [previous, next] = [next, previous];
  }
  const matches = new Int32Array(lyrics.length).fill(-1);
  let i = lyrics.length, j = recognized.length;
  while (i > 0 && j > 0) {
    const step = trace[i * columns + j];
    if (step === 3) matches[--i] = --j;
    else if (step === 1) j--;
    else i--;
  }
  return matches;
}

function distinctOccurrences(text: string, phrase: string) {
  let count = 0, index = 0;
  while (phrase && (index = text.indexOf(phrase, index)) >= 0) { count++; index += phrase.length; }
  return count;
}

export function alignPlainLyrics(lines: readonly string[], output: TranscriptionOutput, durationMs: number, normalize = (text: string) => text): LyricTimingRow[] {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > LYRIC_ALIGNMENT_LIMITS.durationMs
    || !lines.length || lines.length > LYRIC_ALIGNMENT_LIMITS.lines || lines.join("").length > LYRIC_ALIGNMENT_LIMITS.chars) {
    throw new Error("歌词校准超出本地分析预算。");
  }
  const words = observedWords(output, durationMs);
  const sequence: string[] = [], wordByCharacter: number[] = [];
  for (const [i, word] of words.entries()) {
    for (const char of letters(normalize(word.text))) { sequence.push(char); wordByCharacter.push(i); }
    if (sequence.length > LYRIC_ALIGNMENT_LIMITS.recognizedChars) throw new Error("本次识别过长，请分段校准。");
  }
  const needle = lines.map((line) => letters(normalize(line)));
  const soundCache = new Map<string, string>();
  const lyricUnits = needle.flat();
  const asrSounds = phonetics(sequence, soundCache);
  const alignment = monotoneMatches(lyricUnits, sequence, phonetics(lyricUnits, soundCache), asrSounds);
  const recognizedText = sequence.join("");
  const repetitions = new Map<string, number>();
  for (const chars of needle) {
    const text = chars.join("");
    repetitions.set(text, (repetitions.get(text) ?? 0) + 1);
  }
  let cursor = 0;
  const result = lines.map((text, index): LyricTimingRow => {
    const chars = needle[index];
    const aligned = [...alignment.subarray(cursor, cursor + chars.length)];
    const matches = aligned.filter((offset) => offset >= 0);
    const exact = aligned.filter((offset, charIndex) => offset >= 0 && chars[charIndex] === sequence[offset]).length;
    cursor += chars.length;
    const empty = { id: "song-lyric-" + (index + 1), text, startMs: null, endMs: null, confirmed: false };
    const coverage = (exact + (matches.length - exact) * 0.8) / Math.max(chars.length, 1);
    if (!matches.length || coverage < 0.70 || exact < Math.ceil(chars.length / 3) || (matches.length < 2 && chars.length !== 1)) {
      return { ...empty, reason: "识别内容不足，请试听核对。" };
    }
    const repeated = repetitions.get(chars.join("")) ?? 0;
    if (repeated > 1 && distinctOccurrences(recognizedText, chars.join("")) > repeated) {
      return { ...empty, reason: "识别到额外的重复歌词，需要核对对应的演唱轮次。" };
    }
    const first = matches[0], last = matches.at(-1)!;
    const evidence = words.slice(wordByCharacter[first], wordByCharacter[last] + 1);
    const density = matches.length / (last - first + 1);
    if (density < 0.55 || evidence.at(-1)!.endMs - evidence[0].startMs > 30_000
      || evidence.some((word, i) => i > 0 && word.startMs - evidence[i - 1].endMs > 1800)) {
      return { ...empty, reason: "匹配跨越较长间隔或夹杂其他识别内容，请核对。" };
    }
    return {
      ...empty, startMs: evidence[0].startMs, endMs: evidence.at(-1)!.endMs,
      evidence: { source: evidence.some((word) => word.lyricWindow) ? "LOCAL_WHISPER_WINDOW" : "LOCAL_WHISPER",
        words: evidence, textScore: coverage * 0.7 + density * 0.3 },
    };
  });
  const shared = new Set<string>();
  let previous: LyricTimingRow | undefined;
  for (const row of result) {
    if (row.startMs === null) continue;
    if (previous?.endMs !== null && previous && row.startMs < previous.endMs) {
      shared.add(previous.id); shared.add(row.id);
    }
    previous = row;
  }
  const repeatedRows = new Map<string, LyricTimingRow[]>();
  for (const [i, row] of result.entries()) {
    const phrase = needle[i].join("");
    if ((repetitions.get(phrase) ?? 0) < 2) continue;
    const group = repeatedRows.get(phrase) ?? [];
    group.push(row);
    repeatedRows.set(phrase, group);
  }
  const ambiguous = new Set<string>();
  for (const rows of repeatedRows.values()) {
    if (rows.some((row) => shared.has(row.id) || row.startMs === null || (row.evidence?.textScore ?? 0) < 0.78)) {
      rows.forEach((row) => ambiguous.add(row.id));
    }
  }
  return result.map((row) => shared.has(row.id) || ambiguous.has(row.id) ? {
    ...row, startMs: null, endMs: null,
    reason: shared.has(row.id) ? "相邻歌词共用一段识别时间，需人工核对边界。" : "重复歌词缺少足够的独立时间证据，需核对演唱轮次。",
  } : row);
}

export function detectLyricSpeechRegions(samples: Float32Array, sampleRate = 16_000): SpeechRegion[] {
  const regions = detectSpeechRegions(samples, sampleRate);
  if (regions.length || samples.length <= sampleRate * 10) return regions;
  // A few sung lines can sit below the global speech percentile in a long,
  // mostly silent range. Reuse the same detector with shorter local context.
  const local: SpeechRegion[] = [];
  const windowSamples = sampleRate * 10;
  for (let offset = 0; offset < samples.length; offset += windowSamples) {
    const baseMs = Math.round(offset * 1000 / sampleRate);
    for (const region of detectSpeechRegions(samples.subarray(offset, offset + windowSamples), sampleRate)) {
      local.push({ startMs: region.startMs + baseMs, endMs: region.endMs + baseMs });
    }
  }
  return local;
}

export function lyricRecognitionWindows(regions: readonly SpeechRegion[], durationMs: number): SpeechRegion[] {
  const merged: SpeechRegion[] = [];
  for (const region of regions) {
    const previous = merged.at(-1);
    if (previous && region.startMs - previous.endMs < 520) previous.endMs = region.endMs;
    else merged.push({ ...region });
  }
  // These windows bound a separate local recognition pass. Acoustic activity alone
  // never becomes a cue. Longer or excess windows are left for review.
  return merged.filter((region) => region.endMs - region.startMs >= 350 && region.endMs - region.startMs <= 16_000)
    .slice(0, 12).map((region) => ({ startMs: Math.max(0, region.startMs - 100), endMs: Math.min(durationMs, region.endMs + 100) }));
}

export function recognizedLyricWindow(output: TranscriptionOutput, region: SpeechRegion): TranscriptionChunk | undefined {
  const text = output.chunks?.map((chunk) => chunk.text ?? "").join("").trim() || output.text?.trim();
  if (!text) return undefined;
  return { text, timestamp: [region.startMs / 1000, region.endMs / 1000], lyricWindow: true };
}

export function hasValidLyricRange(row: LyricTimingRow, durationMs: number): row is LyricTimingRow & { startMs: number; endMs: number } {
  return row.startMs !== null && row.endMs !== null && Number.isSafeInteger(row.startMs) && Number.isSafeInteger(row.endMs)
    && row.startMs >= 0 && row.endMs > row.startMs && row.endMs <= durationMs;
}

export function lyricTimingRowsInRange(rows: readonly LyricTimingRow[], sourceInMs: number, sourceOutMs: number) {
  return rows.map((row) => hasValidLyricRange(row, sourceOutMs) && row.startMs >= sourceInMs
    ? row : { ...row, confirmed: false });
}

export function toReviewedLyricCaptions(rows: readonly LyricTimingRow[], durationMs: number, digest?: string): TimelineCaption[] {
  if (digest !== undefined && !/^[0-9a-f]{64}$/.test(digest)) throw new Error("歌曲文件身份无法核实。");
  let priorEnd = 0;
  return rows.filter((row) => row.confirmed).map((row) => {
    if (!hasValidLyricRange(row, durationMs) || row.startMs < priorEnd) throw new Error("已确认区间超出歌曲、重叠或顺序不一致。");
    priorEnd = row.endMs;
    return { id: row.id, text: row.text, startMs: row.startMs, endMs: row.endMs, provenance: digest ? "REVIEWED_LYRIC" : "MANUAL",
      ...(digest ? { lyricSongDigest: digest } : {}), needsReview: false, lyricTextSource: row.textSource ?? "USER_ORIGINAL",
      lyricTimingSource: row.edited ? "USER_SET" : row.timingSource ?? (!row.evidence ? "USER_SET"
        : row.evidence.source === "LOCAL_WHISPER_WINDOW" ? "USER_REVIEWED_WINDOW" : "USER_REVIEWED_WHISPER") };
  });
}
