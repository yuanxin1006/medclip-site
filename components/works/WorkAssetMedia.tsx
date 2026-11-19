"use client";

import { useState } from "react";
import MusicPlayer from "../music/MusicPlayer";
import type { WorkAsset } from "../../lib/works/types";
import { usePrivateMedia } from "./usePrivateMedia";

export default function WorkAssetMedia({ asset, title }: { asset: WorkAsset; title: string }) {
  const [requested, setRequested] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const { url, failed, loading } = usePrivateMedia("work-media", asset.storage_path, requested || asset.asset_type === "image");
  if (failed || mediaError) return <p role="status">媒体暂时无法播放。请核对文件是否仍存在，或尝试支持该编码的浏览器。</p>;
  if (!url) return loading ? <p role="status">正在读取私有媒体…</p> : asset.asset_type === "image" ? null :
    <button type="button" className="platform-secondary-button" onClick={() => setRequested(true)} aria-label={"加载 " + title}>加载{asset.asset_type === "video" ? "视频" : "音频"}</button>;
  if (asset.asset_type === "image") return <div className="work-image-frame">
    <img alt={title + " 的作品图片"} loading="lazy" onError={() => setMediaError(true)} src={url} />
  </div>;
  if (asset.asset_type === "video") return <video className="work-video" controls playsInline preload="metadata"
    aria-label={"播放 " + title} onError={() => setMediaError(true)} src={url} />;
  return <MusicPlayer artist="作品音频" durationSeconds={asset.duration_seconds ?? 0} src={url} title={title} />;
}
