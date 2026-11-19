import { exactSongSampleRange } from "./editor-export-clock.ts";
import { stretchExportPcm } from "./editor-export-stretch";
import { loadExportMedia } from "./editor-export-media";
import { MAX_SONG_SPEED } from "./editor-song-speed.ts";

const SAMPLE_RATE = 48_000;

export async function renderRetimedSong(
  url: string, selection: { sourceInMs: number; sourceOutMs: number }, durationMs: number, rate: number, cancelled: () => boolean,
) {
  if (!url.startsWith("blob:") || rate <= 1 || rate > MAX_SONG_SPEED || !Number.isFinite(rate)
    || !Number.isSafeInteger(durationMs) || durationMs < 1000 || durationMs > 300_000
    || Math.round((selection.sourceOutMs - selection.sourceInMs) / rate) !== durationMs) throw Error("歌曲倍速或源选区不符合保调导出范围。");
  const response = await fetch(url);
  if (!response.ok) throw Error("无法读取已审核的本地歌曲。");
  const blob = await response.blob();
  if (blob.size > 40 * 1024 * 1024) throw Error("歌曲文件超过本地保调处理预算（40 MiB）。");
  const source = await new OfflineAudioContext(2, 1, SAMPLE_RATE).decodeAudioData(await blob.arrayBuffer());
  if (source.numberOfChannels > 2 || source.duration > 300) throw Error("保调处理最多支持 5 分钟的单声道或立体声歌曲。");
  const range = exactSongSampleRange(selection, (selection.sourceOutMs - selection.sourceInMs) / 1000, SAMPLE_RATE, source.length);
  const input = Array.from({ length: source.numberOfChannels }, (_, ch) => source.getChannelData(ch).subarray(range.start, range.end));
  const frames = Math.round(durationMs / 1000 * SAMPLE_RATE);
  const rendered = await stretchExportPcm(input, SAMPLE_RATE, frames, t => t * (range.end - range.start) / frames, cancelled);
  if (!rendered.planes.every(plane => plane.length === frames && plane.every(Number.isFinite))) {
    throw Error("保调处理未生成完整有效的 PCM，已停止。");
  }
  return rendered.planes;
}

export async function preflightRetimedSong(
  url: string, selection: { sourceInMs: number; sourceOutMs: number }, durationMs: number, rate: number,
  width: number, height: number, cancelled: () => boolean,
) {
  const media = await loadExportMedia();
  if (!await media.canEncodeVideo("vp8", { width, height, bitrate: 8_000_000 })
    || !await media.canEncodeAudio("opus", { numberOfChannels: 2, sampleRate: SAMPLE_RATE, bitrate: 192_000 })) {
    throw Error("当前浏览器不支持此方案的 VP8／Opus 导出，歌曲调速未执行。");
  }
  await renderRetimedSong(url, selection, durationMs, rate, cancelled);
}
