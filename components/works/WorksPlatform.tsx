"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "../auth/AuthProvider";
import {
  deleteWork,
  getOwnWorks,
} from "../../lib/works/works";
import type { WorkWithAssets } from "../../lib/works/types";
import WorkCard from "./WorkCard";
import WorkFormModal from "./WorkFormModal";

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : "请求未完成，请稍后重试。";
}

export default function WorksPlatform() {
  const router = useRouter();
  const { user, loading: authLoading } = useAuth();
  const requestVersion = useRef(0);
  const [ownWorks, setOwnWorks] = useState<WorkWithAssets[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editingWork, setEditingWork] = useState<WorkWithAssets | null | undefined>(undefined);
  const deletingWork = useRef(false);
  const [confirmingWork, setConfirmingWork] = useState<WorkWithAssets>();
  const confirmDialog = useRef<HTMLDialogElement>(null);
  const [deletingWorkId, setDeletingWorkId] = useState<string | null>(null);

  const loadWorks = useCallback(async () => {
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);
    try {
      const mine = user ? await getOwnWorks() : [];
      if (version === requestVersion.current) setOwnWorks(mine);
    } catch (loadError) {
      if (version === requestVersion.current) setError(messageFrom(loadError));
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (authLoading) return;
    void loadWorks();
    return () => { requestVersion.current += 1; };
  }, [authLoading, loadWorks]);

  const openNewWork = () => {
    setNotice(null);
    if (!user) {
      router.push("/auth");
      return;
    }
    setEditingWork(null);
  };

  useEffect(() => {
    const dialog = confirmDialog.current;
    if (confirmingWork?.user_id === user?.id && dialog && !dialog.open) dialog.showModal();
  }, [confirmingWork, user?.id]);

  const remove = async (work: WorkWithAssets) => {
    if (deletingWork.current || work.user_id !== user?.id) return;
    if (!work.video_project && !work.is_video_export && !window.confirm(`确定删除《${work.title}》吗？作品媒体也会按安全顺序删除，此操作不可撤销。`)) return;
    deletingWork.current = true;
    setDeletingWorkId(work.id);
    setError(null);
    setNotice(null);
    try {
      await deleteWork(work.id);
      setNotice(work.video_project ? "已删除云端工程，本地原文件已保留。" : "作品及其媒体已删除。");
      setOwnWorks((rows) => rows.filter((row) => row.id !== work.id));
      await loadWorks();
    } catch (deleteError) {
      await loadWorks().catch(() => undefined);
      setError(messageFrom(deleteError));
    } finally {
      deletingWork.current = false;
      setDeletingWorkId(null);
    }
  };

  const visibleOwnWorks = useMemo(() => ownWorks.filter((work) => work.user_id === user?.id), [ownWorks, user?.id]);
  return (
    <section id="my-works" className="works-platform works-private-section" aria-labelledby="my-works-title">
      <div className="works-section-heading"><h2 id="my-works-title">我的视频和其他作品</h2>
        {user && <button className="platform-primary-button" onClick={openNewWork} type="button">新建作品</button>}
      </div>
      {error && <div className="music-page-message is-error" role="alert">{error}<button onClick={() => void loadWorks()} type="button">重试</button></div>}
      {notice && <div className="music-page-message is-success" role="status">{notice}</div>}
        {!user && !authLoading && <div className="music-empty-state"><strong>登录后管理作品</strong><span>作品与媒体仅自己可见。</span><button onClick={() => router.push("/auth")} type="button">前往登录</button></div>}
        {user && loading && <div className="music-empty-state">正在读取我的作品…</div>}
        {user && !loading && visibleOwnWorks.length === 0 && <div className="music-empty-state"><strong>你还没有多媒体作品</strong></div>}
        {user && !loading && visibleOwnWorks.length > 0 && (
          <div className="works-feed">{visibleOwnWorks.map((work) => <WorkCard key={work.id} mine deleting={deletingWorkId !== null}
            onDelete={() => work.video_project || work.is_video_export ? setConfirmingWork(work) : void remove(work)}
            onEdit={() => setEditingWork(work)} work={work} />)}</div>
        )}
        {deletingWorkId && <p className="music-delete-progress" role="status">正在删除作品…</p>}
      {confirmingWork && confirmingWork.user_id === user?.id && <dialog ref={confirmDialog} className="platform-modal work-delete-dialog"
        aria-labelledby="delete-video-project-title" onCancel={(event) => { event.preventDefault(); setConfirmingWork(undefined); }}>
        <h2 id="delete-video-project-title">删除视频作品</h2>
        <p>确定删除《{confirmingWork.title}》的{confirmingWork.video_project ? "云端工程" : "成片记录及其云端文件"}吗？本地原文件将保留。此操作不可撤销。</p>
        <footer className="work-card-actions">
          <button autoFocus className="platform-secondary-button" type="button" onClick={() => setConfirmingWork(undefined)}>取消</button>
          <button className="platform-secondary-button is-danger" type="button" onClick={() => {
            setConfirmingWork(undefined);
            void remove(confirmingWork);
          }}>确认删除</button>
        </footer>
      </dialog>}
      {editingWork !== undefined && user && (!editingWork || editingWork.user_id === user.id) && (
        <WorkFormModal initialWork={editingWork} onChanged={loadWorks} onClose={() => setEditingWork(undefined)} />
      )}
    </section>
  );
}
