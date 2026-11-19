"use client";

import { useEffect, useState } from "react";
import {
  assertWorkAssetCount,
  MAX_WORK_ASSETS,
  validateWorkAssetFile,
} from "../../lib/works/files";
import {
  createWorkDraft,
  getOwnWork,
  removeWorkAsset,
  updateWorkDraft,
  uploadWorkAsset,
} from "../../lib/works/works";
import { mergePersistedWork, refreshPersistedMutation, runMutationThenRefresh } from "../../lib/works/consistency";
import type { WorkAssetType, WorkWithAssets } from "../../lib/works/types";
import WorkAssetMedia from "./WorkAssetMedia";

type WorkFormModalProps = {
  initialWork?: WorkWithAssets | null;
  onChanged: () => Promise<void>;
  onClose: () => void;
};

type PendingFile = {
  id: string;
  file: File;
  assetType: WorkAssetType;
};

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : "操作未完成，请稍后重试。";
}

function PendingPreview({ pending }: { pending: PendingFile }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const nextUrl = URL.createObjectURL(pending.file);
    setUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [pending.file]);
  if (!url) return <span className="work-media-loading">正在准备预览…</span>;
  if (pending.assetType === "image") return <img alt={pending.file.name} loading="lazy" src={url} />;
  if (pending.assetType === "video") return <video controls preload="metadata" src={url} />;
  return <audio controls preload="metadata" src={url} />;
}

export default function WorkFormModal({ initialWork = null, onChanged, onClose }: WorkFormModalProps) {
  const [work, setWork] = useState<WorkWithAssets | null>(initialWork);
  const [title, setTitle] = useState(initialWork?.title ?? "");
  const [body, setBody] = useState(initialWork?.body ?? "");
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const addFiles = (files: FileList | null) => {
    if (!files) return;
    setError(null);
    try {
      const additions = [...files].map((file) => ({
        id: crypto.randomUUID(),
        file,
        assetType: validateWorkAssetFile(file).assetType,
      }));
      assertWorkAssetCount((work?.assets.length ?? 0) + pendingFiles.length, additions.length);
      setPendingFiles((current) => [...current, ...additions]);
    } catch (selectionError) {
      setError(messageFrom(selectionError));
    }
  };

  const saveDraft = async () => {
    const cleanTitle = title.trim();
    const cleanBody = body.trim();
    if (!cleanTitle) {
      setError("请填写作品标题。");
      return;
    }
    if (!cleanBody && (work?.assets.length ?? 0) + pendingFiles.length === 0 && !work?.source_music_track_id) {
      setError("请填写正文或至少添加一个媒体附件。");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    let current = work;
    let persistenceStarted = false;
    const savedPendingIds = new Set<string>();
    const creating = !current;
    try {
      const previous = current;
      const mutation = await runMutationThenRefresh(
        () => creating
          ? createWorkDraft({ title: cleanTitle, body: cleanBody })
          : updateWorkDraft(previous!.id, { title: cleanTitle, body: cleanBody, published: false }),
        (persisted) => getOwnWork(persisted.id),
        (persisted) => {
          persistenceStarted = true;
          current = mergePersistedWork(previous, persisted);
          setWork(current);
        },
      );
      current = mutation.hydrated ?? mergePersistedWork(previous, mutation.persisted);
      setWork(current);

      let nextOrder = current.assets.length;
      for (const pending of pendingFiles) {
        const uploaded = await uploadWorkAsset(current.id, pending.file, nextOrder, pending.id);
        current = { ...current, assets: [...current.assets, uploaded] };
        setWork(current);
        savedPendingIds.add(pending.id);
        nextOrder += 1;
      }

      const refreshed = await refreshPersistedMutation(current, (persisted) => getOwnWork(persisted.id));
      current = refreshed.hydrated ?? current;
      setWork(current);
      setTitle(current.title);
      setBody(current.body);
      setPendingFiles([]);
      let successNotice = refreshed.refreshError
        ? creating
          ? "草稿已创建，但作品详情暂时未能刷新。不会重复创建草稿，可稍后重新打开。"
          : "更新已保存，但最新作品详情暂时无法读取。无需重复提交，可稍后重新打开。"
        : current.assets.length > 0
          ? "作品和媒体已私有保存。"
          : "文字作品已私有保存。";
      try {
        await onChanged();
      } catch {
        successNotice = `${successNotice} 作品列表也暂时未能刷新。`;
      }
      setNotice(successNotice);
    } catch (saveError) {
      if (savedPendingIds.size > 0) {
        setPendingFiles((files) => files.filter((pending) => !savedPendingIds.has(pending.id)));
      }
      setError(`${messageFrom(saveError)}${persistenceStarted ? " 已成功保存的数据会保留，可直接重试。" : ""}`);
      if (current) {
        const refreshed = await getOwnWork(current.id).catch(() => null);
        if (refreshed) setWork(refreshed);
      }
      await onChanged().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const removeExisting = async (assetId: string) => {
    if (!work || busy || !window.confirm("确定删除这个媒体附件吗？此操作不可撤销。")) return;
    setBusy(true);
    setError(null);
    try {
      await removeWorkAsset(assetId);
      setWork({ ...work, assets: work.assets.filter((asset) => asset.id !== assetId) });
      setNotice("附件已删除。");
      await onChanged().catch(() => setNotice("附件已删除，作品列表暂时未刷新。"));
    } catch (error) {
      setError(messageFrom(error));
    } finally { setBusy(false); }
  };

  return (
    <div className="platform-modal-backdrop" role="presentation">
      <section aria-labelledby="work-form-title" aria-modal="true" className="platform-modal work-form-modal" role="dialog">
        <button aria-label="关闭作品窗口" className="platform-modal-close" disabled={busy} onClick={onClose} type="button">×</button>
        <h2 id="work-form-title">{work ? "编辑作品" : "新建作品"}</h2>
        <p className="work-form-intro">保存后仅自己可见。</p>
        <div className="platform-form">
          <label>标题<input disabled={busy} maxLength={200} onChange={(event) => setTitle(event.target.value)} placeholder="作品标题" value={title} /></label>
          <label>正文<textarea disabled={busy} maxLength={50000} onChange={(event) => setBody(event.target.value)} placeholder="写下创作说明、故事或正文……" rows={7} value={body} /></label>
          <label className="platform-file-field">添加图片、视频或音频
            <input accept="image/jpeg,image/png,image/webp,video/mp4,video/webm,audio/mpeg,audio/wav,audio/x-wav,audio/wave" disabled={busy} multiple onChange={(event) => { addFiles(event.target.files); event.target.value = ""; }} type="file" />
            <span>最多 {MAX_WORK_ASSETS} 个附件；图片 10 MB、视频 200 MB、音频 100 MB。</span>
          </label>
        </div>

        {(work?.assets.length || pendingFiles.length) ? (
          <div className="work-form-assets">
            <h3>已添加媒体 <span>{(work?.assets.length ?? 0) + pendingFiles.length}/{MAX_WORK_ASSETS}</span></h3>
            {work?.assets.map((asset) => (
              <div className="work-form-asset" key={asset.id}>
                <WorkAssetMedia asset={asset} title={work.title} />
                <span>{{ image: "图片", video: "视频", audio: "音频" }[asset.asset_type]}，已保存，顺序 {asset.sort_order + 1}</span>
                <button disabled={busy} onClick={() => void removeExisting(asset.id)} type="button">删除</button>
              </div>
            ))}
            {pendingFiles.map((pending, index) => (
              <div className="work-form-asset" key={pending.id}>
                <PendingPreview pending={pending} />
                <span>{{ image: "图片", video: "视频", audio: "音频" }[pending.assetType]}，待保存，顺序 {(work?.assets.length ?? 0) + index + 1}</span>
                <button disabled={busy} onClick={() => setPendingFiles((files) => files.filter((item) => item.id !== pending.id))} type="button">移除</button>
              </div>
            ))}
          </div>
        ) : null}

        {error && <p className="music-form-error" role="alert">{error}</p>}
        {notice && <p className="music-form-notice" role="status">{notice}</p>}
        <div className="music-form-actions">
          <button className="platform-secondary-button" disabled={busy} onClick={() => void saveDraft()} type="button">{busy ? "处理中…" : "保存作品"}</button>
        </div>
      </section>
    </div>
  );
}
