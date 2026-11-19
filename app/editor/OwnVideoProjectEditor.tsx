"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { useAuth } from "../../components/auth/AuthProvider";
import { getOwnWork } from "../../lib/works/works";
import { parseSavedVideoProject, type SavedVideoProject } from "../../lib/works/video-project";
import type { Work } from "../../lib/works/types";
import EditorStudio from "./EditorStudio";
import EditorHeaderOffset from "./EditorHeaderOffset";
import visual from "./EditorVisual.module.css";

export type OpenVideoProject = { work: Pick<Work, "id" | "updated_at" | "title">; snapshot: SavedVideoProject };

export default function OwnVideoProjectEditor() {
  const id = useSearchParams().get("id") ?? "";
  const { user, loading } = useAuth();
  const ownerId = user?.id;
  const [outcome, setOutcome] = useState<{ ownerId: string; id: string; initial?: OpenVideoProject }>();
  useEffect(() => {
    if (!ownerId) return;
    let active = true;
    void getOwnWork(id).then((work) => {
      const snapshot = !work.published && work.user_id === ownerId && parseSavedVideoProject(work.video_project);
      if (active) setOutcome({ ownerId, id, ...(snapshot ? { initial: { work, snapshot } } : {}) });
    }).catch(() => { if (active) setOutcome({ ownerId, id }); });
    return () => { active = false; };
  }, [id, ownerId]);
  const current = outcome?.id === id && outcome.ownerId === ownerId ? outcome : undefined;
  if (current?.initial) return <div className={visual.scope} data-editor-layout>
    <EditorStudio key={ownerId + ":" + id} cloud={current.initial} /><EditorHeaderOffset />
  </div>;
  return <main className="platform-page">
    {loading || (user && !current) ? <p role="status">正在读取私有视频工程…</p> :
      !user ? <section><h1>登录后打开视频工程</h1><Link href="/auth">登录 / 注册</Link></section> :
        <section><h1>无法打开此视频工程</h1><p>请确认作品仍存在，并使用作品创建者的账号。</p><Link href="/music#my-works">返回我的作品</Link></section>}
  </main>;
}

