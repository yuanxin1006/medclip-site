"use client";

import Link from "next/link";
import type { WorkWithAssets } from "../../lib/works/types";
import { deriveWorkContentKind } from "../../lib/works/workflow";
import WorkAssetMedia from "./WorkAssetMedia";

type WorkCardProps = {
  mine?: boolean;
  onDelete?: () => void;
  deleting?: boolean;
  onEdit?: () => void;
  work: WorkWithAssets;
};

export default function WorkCard({ mine = false, onDelete, onEdit, deleting = false, work }: WorkCardProps) {
  const kind = deriveWorkContentKind(work.body, work.assets, work.source_music_track_id);
  const videoProject = work.video_project;
  const author = work.author?.display_name.trim() || "Unknown creator";
  return (
    <article className="work-card" id={mine ? undefined : "work-" + work.id}>
      <header className="work-card-header">
        <span className="work-kind-badge">{videoProject ? "视频剪辑工程" : work.is_video_export ? "视频成片" : { TEXT: "文字", IMAGE: "图片", VIDEO: "视频", AUDIO: "音频", MIXED: "多媒体" }[kind]}</span>
        <span>{author}</span>
        {mine && <i>{videoProject ? "私有工程" : "仅自己可见"}</i>}
      </header>
      {videoProject && <div className="work-video-cover" aria-hidden="true">▶</div>}
      <h3>{work.title}</h3>
      {videoProject && <p className="work-card-body">画幅 {videoProject.timeline.ratio} · {Math.round(videoProject.timeline.durationMs / 100) / 10} 秒 · 恢复时需重新关联原文件</p>}
      {work.body && <p className="work-card-body">{work.body}</p>}
      {work.assets.length > 0 && (
        <div className={`work-media-grid ${work.assets.length === 1 ? "is-single" : ""}`}>
          {work.assets.map((asset) => (
            <WorkAssetMedia
              asset={asset}
              key={asset.storage_path}
              title={work.title}
            />
          ))}
        </div>
      )}
      {mine && (
        <footer className="work-card-actions">
          {videoProject ? <Link href={"/editor/work?id=" + work.id}>继续编辑</Link> : <button onClick={onEdit} type="button">编辑</button>}
          <button className="is-danger" disabled={deleting} onClick={onDelete} type="button">删除</button>
        </footer>
      )}
    </article>
  );
}
